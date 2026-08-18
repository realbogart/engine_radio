//
//	Streams the currently loaded zip set into icecast.
//
//	Audio is pulled back out of this server's own /track endpoint and pushed to
//	icecast as one continuous connection, so listeners never drop to the
//	fallback between tracks. The ICY title is updated to "local:<index>" as each
//	track comes up, which is what server.js reads back to drive the now playing
//	display.
//
//	Usage: node broadcast.js [--loop] [--start=<track number>]
//
//	Skip to the next track with:  kill -USR1 <pid>
//

var fs = require('fs');
var http = require('http');
var path = require('path');
var url = require('url');
var spawn = require('child_process').spawn;

var config = JSON.parse(fs.readFileSync('config.json').toString());
var loopForever = process.argv.indexOf('--loop') >= 0;

// --start=<track number, 1 based> begins part way into the set.
var startTrack = 0;
for( var arg = 2; arg < process.argv.length; arg++ ) {
	if( process.argv[arg].indexOf('--start=') == 0 ) {
		var requested = parseInt( process.argv[arg].substring(8) );
		startTrack = isNaN(requested) ? 0 : Math.max(0, requested - 1);
	}
}

var streamUrl = url.parse(config.stream_ip);
var icecastHost = streamUrl.hostname;
var icecastPort = streamUrl.port || 80;
var mount = streamUrl.path;

var WORK_DIR = path.resolve(config.zip_work_dir);
var LIST_FILE = path.join(WORK_DIR, 'broadcast.txt');

function getJSON(pathname, onDone) {
	http.get({ hostname: 'localhost', port: config.httpserver_port, path: pathname }, function(response) {
		var body = '';
		response.setEncoding('utf8');
		response.on('data', function(chunk) { body += chunk; });
		response.on('end', function() {
			try {
				onDone(null, JSON.parse(body));
			}
			catch( error ) {
				onDone(error);
			}
		});
	}).on('error', onDone);
}

// Icecast will not let a source change its own title mid-stream, so the title
// goes in through the admin API instead.
function setTitle(song, onDone) {
	var query = '/admin/metadata?mount=' + encodeURIComponent(mount) +
		'&mode=updinfo&song=' + encodeURIComponent(song);

	var auth = config.icecast_admin_user + ':' + config.icecast_admin_password;
	var request = http.get({
		hostname: icecastHost,
		port: icecastPort,
		path: query,
		headers: { 'Authorization': 'Basic ' + Buffer.from(auth).toString('base64') }
	}, function(response) {
		response.resume();
		response.on('end', function() {
			if( response.statusCode != 200 ) {
				console.log( "Could not set title (" + response.statusCode + ")" );
			}
			onDone();
		});
	});

	request.on('error', function(error) {
		console.log( "Could not set title: " + error.message );
		onDone();
	});
}

// ffmpeg's concat demuxer keeps one connection open across the whole set.
function writeConcatList(tracks) {
	var lines = [];
	for( var i = 0; i < tracks.length; i++ ) {
		var trackUrl = 'http://localhost:' + config.httpserver_port + tracks[i].file;
		lines.push("file '" + trackUrl + "'");
	}

	fs.mkdirSync(WORK_DIR, { recursive: true });
	fs.writeFileSync(LIST_FILE, lines.join('\n') + '\n');
}

function startFfmpeg() {
	var target = 'icecast://source:' + config.icecast_source_password + '@' +
		icecastHost + ':' + icecastPort + mount;

	var args = [
		'-hide_banner', '-loglevel', 'warning',
		'-re',
		'-f', 'concat', '-safe', '0',
		'-protocol_whitelist', 'file,http,tcp',
		'-i', LIST_FILE,
		// Re-encode so a set with mixed bitrates still leaves here as one
		// consistent stream.
		'-c:a', 'libmp3lame', '-b:a', '192k', '-ar', '44100', '-ac', '2',
		'-content_type', 'audio/mpeg',
		'-legacy_icecast', '1',
		'-f', 'mp3', target
	];

	var ffmpeg = spawn('ffmpeg', args);
	ffmpeg.stderr.on('data', function(data) { process.stderr.write(data); });
	return ffmpeg;
}

// ffmpeg needs a moment to connect, and icecast rejects metadata for a mount
// that has no source yet, so the title schedule waits for it to appear.
function waitForSource(attemptsLeft, onReady) {
	var auth = config.icecast_admin_user + ':' + config.icecast_admin_password;

	http.get({
		hostname: icecastHost,
		port: icecastPort,
		path: '/admin/stats',
		headers: { 'Authorization': 'Basic ' + Buffer.from(auth).toString('base64') }
	}, function(response) {
		var body = '';
		response.setEncoding('utf8');
		response.on('data', function(chunk) { body += chunk; });
		response.on('end', function() {
			if( body.indexOf('mount="' + mount + '"') >= 0 ) {
				onReady(true);
			}
			else if( attemptsLeft <= 0 ) {
				onReady(false);
			}
			else {
				setTimeout(function() { waitForSource(attemptsLeft - 1, onReady); }, 500);
			}
		});
	}).on('error', function() {
		if( attemptsLeft <= 0 ) {
			onReady(false);
		}
		else {
			setTimeout(function() { waitForSource(attemptsLeft - 1, onReady); }, 500);
		}
	});
}

// Track boundaries are driven off the playlist durations rather than ffmpeg's
// output, so the titles can drift by a second or two over a long set.
function scheduleTitles(tracks, onTrack) {
	var timers = [];
	var offset = 0;

	for( var i = 0; i < tracks.length; i++ ) {
		(function(track, at) {
			timers.push( setTimeout(function() {
				console.log( "-> " + (track.index + 1) + ". " +
					(track.artist ? track.artist + ' - ' : '') + track.title );
				onTrack(track.index);
				setTitle('local:' + track.index, function() {});
			}, at * 1000) );
		})(tracks[i], offset);

		offset += tracks[i].duration || 0;
	}

	return { timers: timers, total: offset };
}

// Playback state, so a skip knows where it is and where to resume from.
var playing = {
	tracks: [],
	ffmpeg: null,
	timers: [],
	index: 0,
	skipTo: -1,
	stopping: false
};

function clearTimers() {
	for( var i = 0; i < playing.timers.length; i++ ) {
		clearTimeout(playing.timers[i]);
	}
	playing.timers = [];
}

// One ffmpeg covers the whole remainder of the set, so moving the play position
// means restarting it from a shorter concat list. Listeners see a brief drop.
function playFrom(startIndex) {
	var remaining = playing.tracks.slice(startIndex);

	if( remaining.length == 0 ) {
		console.log( "Set finished" );
		if( loopForever ) {
			playFrom(0);
		}
		else {
			setTitle('', function() { process.exit(0); });
		}
		return;
	}

	playing.index = startIndex;
	writeConcatList(remaining);

	var ffmpeg = startFfmpeg();
	playing.ffmpeg = ffmpeg;

	waitForSource(40, function(connected) {
		if( !connected ) {
			console.log( "ffmpeg never showed up as a source on " + mount );
			return;
		}

		var scheduled = scheduleTitles(remaining, function(index) {
			playing.index = index;
		});
		playing.timers = scheduled.timers;
		console.log( Math.round(scheduled.total / 60) + " minutes left in the set" );
	});

	ffmpeg.on('exit', function(code) {
		clearTimers();

		if( playing.skipTo >= 0 ) {
			var next = playing.skipTo;
			playing.skipTo = -1;
			playFrom(next);
			return;
		}

		if( playing.stopping ) {
			process.exit(0);
		}

		if( code != 0 ) {
			console.log( "ffmpeg exited with code " + code );
			process.exit(code || 1);
		}

		playFrom(playing.tracks.length);
	});
}

function skip(toIndex) {
	if( playing.ffmpeg == null || playing.skipTo >= 0 ) {
		return;
	}

	if( toIndex >= playing.tracks.length ) {
		console.log( "Already on the last track" );
		return;
	}

	console.log( "Skipping to track " + (toIndex + 1) );
	playing.skipTo = toIndex;
	clearTimers();
	playing.ffmpeg.kill('SIGKILL');
}

function broadcast(startIndex) {
	getJSON('/getPlaylist', function(error, playlist) {
		if( error ) {
			console.log( "Could not read the playlist: " + error.message );
			console.log( "Is server.js running on port " + config.httpserver_port + "?" );
			process.exit(1);
		}

		if( !playlist.tracks || playlist.tracks.length == 0 ) {
			console.log( "No set is loaded. Load one first, e.g.:" );
			console.log( "  curl 'http://localhost:" + config.httpserver_port + "/loadZip?path=<name>.zip'" );
			process.exit(1);
		}

		console.log( "Broadcasting " + playlist.tracks.length + " tracks from " +
			playlist.name + " to " + config.stream_ip );
		console.log( "Skip a track with: kill -USR1 " + process.pid );

		playing.tracks = playlist.tracks;
		playFrom(startIndex);
	});
}

// Skip to the next track.
process.on('SIGUSR1', function() {
	skip(playing.index + 1);
});

process.on('SIGINT', function() {
	console.log( "\nStopping broadcast" );
	playing.stopping = true;
	clearTimers();

	if( playing.ffmpeg ) {
		playing.ffmpeg.kill('SIGKILL');
	}
	else {
		process.exit(0);
	}
});

broadcast(startTrack);
