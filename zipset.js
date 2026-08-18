//
//	Loads a local .zip containing mp3 files and an .m3u playlist.
//
//	The zip is unpacked into a work directory and the m3u is used to decide
//	track order and display names. If the zip has no m3u we fall back to every
//	mp3 in the archive, sorted by name.
//

var fs = require('fs');
var path = require('path');
var AdmZip = require('adm-zip');

var AUDIO_EXTENSIONS = ['.mp3'];
var PLAYLIST_EXTENSIONS = ['.m3u', '.m3u8'];

function hasExtension(name, extensions) {
	var lower = name.toLowerCase();
	for( var i = 0; i < extensions.length; i++ ) {
		if( lower.length > extensions[i].length &&
			lower.lastIndexOf(extensions[i]) == lower.length - extensions[i].length )
		{
			return true;
		}
	}
	return false;
}

// Zip entries and m3u lines both show up with either slash flavour and with
// './' and '../' segments. Flatten all of that so the two can be compared.
function normalizePath(entryPath) {
	var parts = entryPath.replace(/\\/g, '/').split('/');
	var out = [];

	for( var i = 0; i < parts.length; i++ ) {
		var part = parts[i];
		if( part == '' || part == '.' ) {
			continue;
		}
		if( part == '..' ) {
			out.pop();
			continue;
		}
		out.push(part);
	}

	return out.join('/');
}

function baseName(entryPath) {
	var normalized = normalizePath(entryPath);
	var slash = normalized.lastIndexOf('/');
	return slash < 0 ? normalized : normalized.substring(slash + 1);
}

function directoryOf(entryPath) {
	var normalized = normalizePath(entryPath);
	var slash = normalized.lastIndexOf('/');
	return slash < 0 ? '' : normalized.substring(0, slash);
}

// Strips characters that have meaning on disk so an archive can never write
// outside the work directory, no matter what its entry names claim.
function safeFileName(name) {
	var safe = baseName(name).replace(/[^A-Za-z0-9._ ()\[\]&'-]/g, '_');
	if( safe == '' || safe == '.' || safe == '..' ) {
		safe = 'track';
	}
	return safe.substring(0, 100);
}

//
//	.m3u parsing
//

function parseExtInf(line) {
	// #EXTINF:<seconds>,<artist> - <title>
	var body = line.substring(line.indexOf(':') + 1);
	var comma = body.indexOf(',');
	if( comma < 0 ) {
		return null;
	}

	var duration = parseFloat(body.substring(0, comma));
	var display = body.substring(comma + 1).trim();

	var artist = '';
	var title = display;
	var separator = display.indexOf(' - ');
	if( separator > 0 ) {
		artist = display.substring(0, separator).trim();
		title = display.substring(separator + 3).trim();
	}

	return {
		duration: isNaN(duration) || duration < 0 ? null : Math.round(duration),
		artist: artist,
		title: title
	};
}

function parseM3U(text) {
	var lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
	var entries = [];
	var pendingInfo = null;

	for( var i = 0; i < lines.length; i++ ) {
		var line = lines[i].trim();

		if( line == '' ) {
			continue;
		}

		if( line.charAt(0) == '#' ) {
			if( line.substring(0, 8).toUpperCase() == '#EXTINF:' ) {
				pendingInfo = parseExtInf(line);
			}
			continue;
		}

		entries.push({ uri: line, info: pendingInfo });
		pendingInfo = null;
	}

	return entries;
}

//
//	Zip inspection
//

function audioEntries(zip) {
	var entries = zip.getEntries();
	var audio = [];

	for( var i = 0; i < entries.length; i++ ) {
		if( !entries[i].isDirectory && hasExtension(entries[i].entryName, AUDIO_EXTENSIONS) ) {
			audio.push(entries[i]);
		}
	}

	return audio;
}

// Prefer the m3u closest to the root of the archive - players tend to write the
// "real" playlist there and leave per-folder ones deeper in.
function findPlaylistEntry(zip) {
	var entries = zip.getEntries();
	var best = null;
	var bestDepth = -1;

	for( var i = 0; i < entries.length; i++ ) {
		var entry = entries[i];
		if( entry.isDirectory || !hasExtension(entry.entryName, PLAYLIST_EXTENSIONS) ) {
			continue;
		}

		var depth = normalizePath(entry.entryName).split('/').length;
		if( best == null || depth < bestDepth ) {
			best = entry;
			bestDepth = depth;
		}
	}

	return best;
}

function buildLookup(entries) {
	var byPath = {};
	var byName = {};

	for( var i = 0; i < entries.length; i++ ) {
		var normalized = normalizePath(entries[i].entryName).toLowerCase();
		byPath[normalized] = entries[i];

		// First entry wins so a duplicate basename deeper in the zip cannot
		// shadow the one the playlist most likely means.
		var name = baseName(normalized);
		if( !Object.prototype.hasOwnProperty.call(byName, name) ) {
			byName[name] = entries[i];
		}
	}

	return { byPath: byPath, byName: byName };
}

function resolveEntry(lookup, playlistDirectory, uri) {
	if( /^[a-z][a-z0-9+.-]*:\/\//i.test(uri) ) {
		return null; // remote stream, nothing to unpack
	}

	var relative = normalizePath(playlistDirectory + '/' + uri).toLowerCase();
	if( Object.prototype.hasOwnProperty.call(lookup.byPath, relative) ) {
		return lookup.byPath[relative];
	}

	var absolute = normalizePath(uri).toLowerCase();
	if( Object.prototype.hasOwnProperty.call(lookup.byPath, absolute) ) {
		return lookup.byPath[absolute];
	}

	// m3u paths are often written on a different machine than the zip was built
	// on, so fall back to matching the file name alone.
	var name = baseName(absolute);
	if( Object.prototype.hasOwnProperty.call(lookup.byName, name) ) {
		return lookup.byName[name];
	}

	return null;
}

//
//	Track list assembly
//

function tracksFromPlaylist(zip, playlistEntry, missing) {
	var text = zip.readAsText(playlistEntry, 'utf8');
	var parsed = parseM3U(text);
	var lookup = buildLookup(audioEntries(zip));
	var directory = directoryOf(playlistEntry.entryName);
	var tracks = [];

	for( var i = 0; i < parsed.length; i++ ) {
		var entry = resolveEntry(lookup, directory, parsed[i].uri);

		if( entry == null ) {
			missing.push(parsed[i].uri);
			continue;
		}

		var info = parsed[i].info || {};
		tracks.push({
			entry: entry,
			title: info.title || baseName(entry.entryName),
			artist: info.artist || '',
			duration: typeof info.duration == 'number' ? info.duration : null
		});
	}

	return tracks;
}

function tracksFromArchive(zip) {
	var entries = audioEntries(zip);
	entries.sort(function(a, b) {
		var left = normalizePath(a.entryName).toLowerCase();
		var right = normalizePath(b.entryName).toLowerCase();
		return left < right ? -1 : (left > right ? 1 : 0);
	});

	var tracks = [];
	for( var i = 0; i < entries.length; i++ ) {
		tracks.push({
			entry: entries[i],
			title: baseName(entries[i].entryName),
			artist: '',
			duration: null
		});
	}

	return tracks;
}

//
//	Extraction
//

function removeDirectory(directory) {
	if( !fs.existsSync(directory) ) {
		return;
	}

	// rmSync landed in Node 14; keep the old spelling as a fallback.
	if( typeof fs.rmSync == 'function' ) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
	else {
		var names = fs.readdirSync(directory);
		for( var i = 0; i < names.length; i++ ) {
			var child = path.join(directory, names[i]);
			if( fs.statSync(child).isDirectory() ) {
				removeDirectory(child);
			}
			else {
				fs.unlinkSync(child);
			}
		}
		fs.rmdirSync(directory);
	}
}

// One file at a time and asynchronously, so unpacking a long set does not block
// the websocket server for the whole extraction.
function extractTracks(zip, tracks, targetDirectory, onDone) {
	var extracted = [];

	function next(index) {
		if( index >= tracks.length ) {
			onDone(null, extracted);
			return;
		}

		var track = tracks[index];
		var fileName = index + '-' + safeFileName(track.entry.entryName);
		var localPath = path.join(targetDirectory, fileName);

		zip.readFileAsync(track.entry, function(data, err) {
			if( err || data == null ) {
				onDone(new Error('Could not unpack "' + track.entry.entryName + '": ' + (err || 'no data')));
				return;
			}

			fs.writeFile(localPath, data, function(writeError) {
				if( writeError ) {
					onDone(writeError);
					return;
				}

				extracted.push({
					index: extracted.length,
					title: track.title,
					artist: track.artist,
					duration: track.duration,
					entry: normalizePath(track.entry.entryName),
					size: data.length,
					localPath: localPath
				});

				next(index + 1);
			});
		});
	}

	next(0);
}

//
//	Public API
//

// Resolves a caller supplied path against the configured root and refuses
// anything that points outside it.
function resolveZipPath(rootDirectory, requestedPath) {
	if( !requestedPath ) {
		return null;
	}

	var root = path.resolve(rootDirectory);
	var target = path.resolve(root, requestedPath);

	if( target != root && target.indexOf(root + path.sep) != 0 ) {
		return null;
	}

	if( !hasExtension(target, ['.zip']) ) {
		return null;
	}

	return target;
}

function load(zipPath, workDirectory, onLoaded) {
	var zip;

	try {
		zip = new AdmZip(zipPath);
	}
	catch( error ) {
		onLoaded(new Error('Could not open "' + zipPath + '": ' + error.message));
		return;
	}

	var missing = [];
	var playlistEntry = findPlaylistEntry(zip);
	var tracks;

	try {
		tracks = playlistEntry ? tracksFromPlaylist(zip, playlistEntry, missing) : tracksFromArchive(zip);
	}
	catch( error ) {
		onLoaded(new Error('Could not read the playlist in "' + zipPath + '": ' + error.message));
		return;
	}

	if( tracks.length == 0 ) {
		onLoaded(new Error('No playable mp3 files found in "' + zipPath + '"'));
		return;
	}

	var id = safeFileName(path.basename(zipPath, path.extname(zipPath)));
	var targetDirectory = path.join(path.resolve(workDirectory), id);

	try {
		removeDirectory(targetDirectory);
		fs.mkdirSync(targetDirectory, { recursive: true });
	}
	catch( error ) {
		onLoaded(new Error('Could not prepare "' + targetDirectory + '": ' + error.message));
		return;
	}

	extractTracks(zip, tracks, targetDirectory, function(error, extractedTracks) {
		if( error ) {
			onLoaded(error);
			return;
		}

		onLoaded(null, {
			id: id,
			name: path.basename(zipPath),
			zipPath: zipPath,
			playlist: playlistEntry ? normalizePath(playlistEntry.entryName) : null,
			missing: missing,
			tracks: extractedTracks
		});
	});
}

// The clients have no use for server side paths, so hand them a trimmed copy.
function toClientPlaylist(set) {
	if( set == null ) {
		return { name: '', playlist: null, tracks: [] };
	}

	var tracks = [];
	for( var i = 0; i < set.tracks.length; i++ ) {
		var track = set.tracks[i];
		tracks.push({
			index: track.index,
			title: track.title,
			artist: track.artist,
			duration: track.duration,
			size: track.size,
			file: '/track?index=' + track.index
		});
	}

	return {
		name: set.name,
		playlist: set.playlist,
		missing: set.missing,
		tracks: tracks
	};
}

module.exports = {
	resolveZipPath: resolveZipPath,
	load: load,
	toClientPlaylist: toClientPlaylist,
	parseM3U: parseM3U,
	normalizePath: normalizePath
};
