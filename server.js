var http = require('http');
var fs = require('fs');
var sheets = require("./sheets");
var zipset = require("./zipset");

//
// Configuration
//


function readConfig(filename) {
	var contents = fs.readFileSync(filename).toString();
	return JSON.parse(contents);
}

var config = readConfig("config.json");


//
//	WebSocket server
//

var WebSocketServer = require('websocket').server;
socketClients = [];

var lastBackground = config.default_background;
var lastActiveShow = -1;
var lastSchedule = JSON.stringify( { shows : [ { time: "00:00", dj:"", name : "", imageLink : config.default_background } ] } );
var lastMetaData = JSON.stringify( { type : "none", id : '' } );

// The zip set that is currently unpacked, and the trimmed copy the clients get.
var currentSet = null;
var lastPlaylist = JSON.stringify( zipset.toClientPlaylist(null) );

function addConnection(connection) {
	connection.send( JSON.stringify({ type : 'setSchedule',   data : lastSchedule }) );
	connection.send( JSON.stringify({ type : 'setBackground', data : lastBackground }) );
	connection.send( JSON.stringify({ type : 'setActiveShow', data : lastActiveShow }) );
	connection.send( JSON.stringify({ type : 'setPlaylist',   data : lastPlaylist }) );
	connection.send( JSON.stringify({ type : 'setMetaData',   data : lastMetaData }) );

	socketClients.push(connection);
	
	for ( var i = socketClients.length - 1; i >= 0; i-- ) {
        if(!socketClients[i].connected) {
			socketClients.splice(i, 1);
		}
    }

    console.log( "("+socketClients.length+") "+"New connection: '"+ connection.remoteAddress +"'" );
}

function sendAll (message) {
	console.log('Sending message to ' + socketClients.length + ' clients: ' + message );
	
    for ( var i=0; i < socketClients.length; i++ ) {
        socketClients[i].send( message );
    }
}

var requestHandler = function(request) {
    var connection = request.accept(null, request.origin);

	connection.on('message', function(message) {
		if( message.type == 'utf8' ) {
			if( message.utf8Data == '"connected"' ) {
				addConnection(connection);
			}
			else
			{
				// TODO: Parse and check message type
				sendAll( JSON.parse( message.utf8Data ) );
			}
		}
	});
}

var spawnSocketServer = function(port) {
    var server = http.createServer(function(request, response) {});
    server.listen(port, function() { });

    wsServer = new WebSocketServer({
        httpServer: server
    });

    wsServer.on('request', requestHandler);
	
	return wsServer;
};

var socketServer = spawnSocketServer(config.websocket_port);
console.log("Starting WebSocket server on port "+config.websocket_port);

//
//	HTTP server
//

var server = http.createServer();

var simpleResponse = function(response) {
	response.writeHead(200, {'Content-Type': 'text/html','Content-Length':11});
	response.write( 'Successful!' );
	response.end();
}

var sendJSON = function(response, status, body) {
	response.writeHead(status, {'Content-Type': 'application/json','Content-Length':Buffer.byteLength(body, 'utf8')});
	response.write(body);
	response.end();
}

// Served with range support so the browser can seek inside a track instead of
// refetching the whole mp3.
var sendTrack = function(request, response, track) {
	fs.stat(track.localPath, function(error, stats) {
		if( error ) {
			response.writeHead(404, {'Content-Type': 'text/plain'});
			response.end('Track file is gone');
			return;
		}

		var start = 0;
		var end = stats.size - 1;
		var range = request.headers.range;
		var match = range ? /bytes=(\d*)-(\d*)/.exec(range) : null;

		if( match ) {
			if( match[1] == '' ) {
				// "bytes=-500" asks for the last 500 bytes
				var suffix = parseInt(match[2]);
				start = isNaN(suffix) ? 0 : Math.max(0, stats.size - suffix);
			}
			else {
				start = parseInt(match[1]);
				if( match[2] != '' ) {
					end = parseInt(match[2]);
				}
			}

			if( isNaN(start) || isNaN(end) || start > end || start >= stats.size ) {
				response.writeHead(416, {'Content-Range': 'bytes */' + stats.size});
				response.end();
				return;
			}

			if( end >= stats.size ) {
				end = stats.size - 1;
			}

			response.writeHead(206, {
				'Content-Type': 'audio/mpeg',
				'Accept-Ranges': 'bytes',
				'Content-Range': 'bytes ' + start + '-' + end + '/' + stats.size,
				'Content-Length': end - start + 1
			});
		}
		else {
			response.writeHead(200, {
				'Content-Type': 'audio/mpeg',
				'Accept-Ranges': 'bytes',
				'Content-Length': stats.size
			});
		}

		if( request.method == 'HEAD' ) {
			response.end();
			return;
		}

		var stream = fs.createReadStream(track.localPath, { start: start, end: end });
		stream.on('error', function(streamError) {
			console.log( "Error streaming track: " + streamError.message );
			response.end();
		});
		stream.pipe(response);
	});
}

var sendPage = function(response) {
	fs.readFile('index.html', "utf-8", function (err, data) {
		data = data.replace("<websocket_server>", config.websocket_server_ip);
		data = data.replace("<stream_ip>", config.stream_ip);
		
		response.writeHead(200, {'Content-Type': 'text/html','Content-Length':data.length});
		response.write(data);
		response.end();
    });
}

var sendAdmin = function(response) {
	fs.readFile('admin.html', "utf-8", function (err, data) {
		data = data.replace("<websocket_server>", config.websocket_server_ip);
		data = data.replace("<stream_ip>", config.stream_ip);
		
		response.writeHead(200, {'Content-Type': 'text/html','Content-Length':data.length});
		response.write(data);
		response.end();
    });
}

var updateBackground = function() {
	var scheduleJSON = JSON.parse(lastSchedule);
	if(lastActiveShow >= 0 && 
		scheduleJSON.shows && 
		lastActiveShow < scheduleJSON.shows.length &&
		scheduleJSON.shows[lastActiveShow].imageLink )
	{
		lastBackground = scheduleJSON.shows[lastActiveShow].imageLink;
	}
	else
	{
		lastBackground = config.default_background;
	}
}

//
//	Local zip sets (mp3 + m3u)
//

// A show points at a local set by putting the zip path in its playlistLink,
// either bare ("sets/friday.zip") or prefixed ("zip:sets/friday.zip").
var zipPathFromLink = function(link) {
	if( typeof link != 'string' ) {
		return null;
	}

	var trimmed = link.trim();
	if( trimmed.toLowerCase().indexOf('zip:') == 0 ) {
		trimmed = trimmed.substring(4);
	}

	if( trimmed.toLowerCase().slice(-4) != '.zip' ) {
		return null;
	}

	return trimmed;
}

var publishPlaylist = function(set) {
	currentSet = set;
	lastPlaylist = JSON.stringify( zipset.toClientPlaylist(set) );
	sendAll( JSON.stringify( { type: 'setPlaylist', data: lastPlaylist } ) );
}

var clearPlaylist = function() {
	if( currentSet == null ) {
		return;
	}

	console.log("Clearing loaded set: " + currentSet.name);
	publishPlaylist(null);
}

var loadZipSet = function(requestedPath, onDone) {
	var zipPath = zipset.resolveZipPath(config.zip_root, requestedPath);

	if( zipPath == null ) {
		onDone( new Error('"' + requestedPath + '" is not a .zip inside "' + config.zip_root + '"') );
		return;
	}

	console.log("Loading zip set: " + zipPath);

	zipset.load(zipPath, config.zip_work_dir, function(error, set) {
		if( error ) {
			console.log( "Error loading zip set: " + error.message );
			onDone(error);
			return;
		}

		console.log( "Loaded " + set.tracks.length + " tracks from " + set.name +
			(set.playlist ? " (" + set.playlist + ")" : " (no m3u, sorted by name)") );

		if( set.missing.length > 0 ) {
			console.log( "Playlist entries with no matching mp3: " + set.missing.join(", ") );
		}

		publishPlaylist(set);
		onDone(null, set);
	});
}

var setLocalTrack = function(trackIndex) {
	if( currentSet == null || trackIndex < 0 || trackIndex >= currentSet.tracks.length ) {
		console.log( "No loaded track with index " + trackIndex );
		return false;
	}

	var track = currentSet.tracks[trackIndex];
	lastMetaData = JSON.stringify( {
		type: 'local',
		id: String(trackIndex),
		title: track.title,
		artist: track.artist
	} );

	sendAll( JSON.stringify( { type: 'setMetaData', data: lastMetaData } ) );
	console.log( "Now playing local track " + trackIndex + ": " + track.title );
	return true;
}

// Shows carrying a zip playlistLink unpack their set when they go on air, so a
// switch from the schedule is enough to bring the track list up.
var updatePlaylistForShow = function() {
	var scheduleJSON;

	try {
		scheduleJSON = JSON.parse(lastSchedule);
	}
	catch( error ) {
		console.log( "Could not read schedule: " + error.message );
		return;
	}

	if( lastActiveShow < 0 || !scheduleJSON.shows || lastActiveShow >= scheduleJSON.shows.length ) {
		clearPlaylist();
		return;
	}

	var requestedPath = zipPathFromLink( scheduleJSON.shows[lastActiveShow].playlistLink );

	if( requestedPath == null ) {
		clearPlaylist();
		return;
	}

	if( currentSet != null && currentSet.zipPath == zipset.resolveZipPath(config.zip_root, requestedPath) ) {
		return; // already unpacked for this show
	}

	loadZipSet( requestedPath, function(error) {
		if( error ) {
			clearPlaylist();
		}
	});
}

var setActiveShow = function(activeShow) {
	lastActiveShow = activeShow;
	updateBackground();
	sendAll( JSON.stringify( { type: 'setActiveShow', data: lastActiveShow } ) );
	sendAll( JSON.stringify( { type: 'setBackground', data: lastBackground } ) );
	console.log("Active show set to " + activeShow);
	updatePlaylistForShow();
}

var setSchedule = function(schedule) {
	lastSchedule = schedule;
	sendAll( JSON.stringify( { type: 'setSchedule', data: lastSchedule } ) );
	setActiveShow(lastActiveShow);
	console.log("New schedule set");
}

server.on('request', function(request, response){
	var url = require('url');
	var method = request.method;
	var url_parts = url.parse(request.url, true);
	var headers = request.headers;
	
	if(url_parts.pathname == "/style"){
		fs.readFile('style.css', function (err, data){
        	response.writeHead(200, {'Content-Type': 'text/css','Content-Length':data.length});
       		response.write(data);
        	response.end();
    	});
	}
	else if(url_parts.pathname == "/fireworks"){
		fs.readFile('fireworks.gif', function (err, data){
        	response.writeHead(200, {'Content-Type': 'image/gif','Content-Length':data.length});
       		response.write(data);
        	response.end();
    	});
	}
	else if(url_parts.pathname == "/simplesocket"){
		fs.readFile('jquery.simple.websocket.js', function (err, data){
        	response.writeHead(200, {'Content-Type': 'text/javascript','Content-Length':data.length});
       		response.write(data);
        	response.end();
    	});
	}
	else if(url_parts.pathname == "/reload"){
		sendAll( JSON.stringify( { type: 'reload', data: 0 } ) );
		simpleResponse(response);
	}
	else if(url_parts.pathname == "/set"){
		if( Object.prototype.hasOwnProperty.call(url_parts.query, 'image') ) {
			console.log("Switching background to: " + url_parts.query.image);
			
			lastBackground = url_parts.query.image;
			sendAll( JSON.stringify( { type: 'setBackground', data: url_parts.query.image } ) );
		}
		
		if( Object.prototype.hasOwnProperty.call(url_parts.query, 'activeShow') ) {
			var activeShow = parseInt(url_parts.query.activeShow);
			if(!isNaN(activeShow))
			{
				setActiveShow(activeShow);
			}
			else
			{
				console.log( "Invalid show index: " + url_parts.query.activeShow );
			}
		}

		if( Object.prototype.hasOwnProperty.call(url_parts.query, 'track') ) {
			var trackIndex = parseInt(url_parts.query.track);
			if(!isNaN(trackIndex))
			{
				setLocalTrack(trackIndex);
			}
			else
			{
				console.log( "Invalid track index: " + url_parts.query.track );
			}
		}

		simpleResponse(response);
	}
	else if(url_parts.pathname == "/admin"){
		sendAdmin(response);
	}
	else if(url_parts.pathname == "/getSchedule"){
		response.writeHead(200, {'Content-Type': 'application/json','Content-Length':Buffer.byteLength(lastSchedule, 'utf8')});
       	response.write(lastSchedule);
        response.end();
	}
	else if(url_parts.pathname == "/getSchedules"){
		sheets.loadSchedules( function(schedules){
			var schedulesText = JSON.stringify(schedules);
			response.writeHead(200, {'Content-Type': 'application/json', 'Content-Length':Buffer.byteLength(schedulesText, 'utf8')});
       		response.write(schedulesText);
        	response.end();
		});
	}
	else if(url_parts.pathname == "/getPlaylist"){
		sendJSON(response, 200, lastPlaylist);
	}
	else if(url_parts.pathname == "/loadZip"){
		loadZipSet( url_parts.query.path, function(error, set) {
			if( error ) {
				sendJSON( response, 400, JSON.stringify( { error: error.message } ) );
				return;
			}

			sendJSON( response, 200, JSON.stringify( zipset.toClientPlaylist(set) ) );
		});
	}
	else if(url_parts.pathname == "/track"){
		var index = parseInt(url_parts.query.index);

		if( currentSet == null || isNaN(index) || index < 0 || index >= currentSet.tracks.length ) {
			response.writeHead(404, {'Content-Type': 'text/plain'});
			response.end('No such track');
		}
		else {
			sendTrack(request, response, currentSet.tracks[index]);
		}
	}
	else if(url_parts.pathname == "/updateSchedule"){
		if(request.method == 'POST') {
			var postString = '';

			request.on('data', function (data) {
				postString += data;
			});
		
			request.on('end', function () {
				setSchedule(postString);
			});
		}
		
		simpleResponse(response);
	}
	else {
		sendPage(response);
	}
});

var streamHeaders;
function readIcyMetaData () {
	// Follow whatever the page is told to play, so a local icecast can be used
	// for development instead of the production server.
	var streamUrl = require('url').parse(config.stream_ip);
	var options = {
		hostname: streamUrl.hostname,
		port: streamUrl.port || 80,
		path: streamUrl.path,
		headers: { 'Icy-MetaData' : '1' }
	};
	
	// Every failure path funnels through here so a reconnect is never scheduled
	// twice for the same attempt (aborting also raises an error event).
	var restarted = false;
	var restart = function(reason) {
		if( restarted ) {
			return;
		}
		restarted = true;

		console.log( reason + ". Reconnecting in 5s" );
		request.abort();
		setTimeout( readIcyMetaData, 5000 );
	};

	var request = http.get(options, (result) => {
		result.setEncoding('ascii');

		streamHeaders = result.headers;
		console.log( "Stream headers: " );
		console.log( streamHeaders );

		var icyMetaInt = parseInt(streamHeaders['icy-metaint']);

		// No source connected yet, or not an icy stream at all. Without this
		// the listener would sit on a dead response forever.
		if( result.statusCode != 200 || isNaN(icyMetaInt) ) {
			result.resume();
			restart( "Stream is not sending metadata (status " + result.statusCode + ")" );
			return;
		}

		var data = [];
		result.on('data', (chunk) => {
			data = data + chunk;
			
			if( data.length > icyMetaInt + 512 )
			{				
				var metadata = data.substring( icyMetaInt );
				var metalength = 16 * parseInt( metadata.charCodeAt(0) );
				
				if( metalength > 0 )
				{
					metadata = metadata.substring( 1, metalength );
					
					var titleStart = metadata.search( "'" );
					var title = metadata.substring( titleStart + 1 );
					
					var titleStop = title.search( "'" );
					title = title.substring( 0, titleStop );
					
					if( title.length == 0 )
					{
						restart( "No metadata" );
					}
					else
					{
						var parts = title.split(":");

						// A local set announces itself as "local:<track index>",
						// which we expand from the loaded playlist.
						if( parts[0] == 'local' && setLocalTrack( parseInt(parts[1]) ) )
						{
							// setLocalTrack already published the metadata
						}
						else
						{
							lastMetaData = JSON.stringify( { type : parts[0], id : parts[1] } );
							console.log( "New metadata: " + lastMetaData );
							sendAll( JSON.stringify( { type: 'setMetaData', data: lastMetaData } ) );
						}
					}
				}
				
				data = data.substring( icyMetaInt + metalength + 1 );
			}
		}).on('error', (e) => {
			restart( "Stream read error: " + e.message );
		});
	});

	// Fires when icecast is unreachable, e.g. it has not been started yet.
	request.on('error', function(error) {
		restart( "Stream connection error: " + error.message );
	});
}

console.log("Starting HTTP server on port "+config.httpserver_port);
server.listen(config.httpserver_port);

readIcyMetaData();
