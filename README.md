# engine_radio
friday music broadcasting madness

# Docker
Build with:

```docker build -t engine_radio .```

Run with:

```docker run -p 80:1337 -p 81:1338 -it --rm --name cobrakai engine_radio```


Assumes you have icecast running on the same server on port 8000.

Start icecast using docker with:

```docker run -p 8000:8000 moul/icecast```

# Local zip sets

A show can be backed by a local zip containing mp3 files and an `.m3u`, instead
of a spotify playlist. Put the zip under the directory named by `zip_root` in
`config.json` (`sets` by default) and either:

* point a show's `playlistLink` at it (`zip:friday.zip`), so it unpacks by
  itself when that show goes on air, or
* load it by hand from `/admin`, or with
  `curl 'http://localhost:1337/loadZip?path=friday.zip'`

Paths are relative to `zip_root`, so pass the file name on its own. The `.m3u`
sets the running order and the display names; without one, every mp3 in the
archive is used, sorted by name. Unpacked audio lands in `zip_work_dir`
(`zipcache`) and is served from `/track?index=<n>`.

The page shows the current track only. That comes from the stream's ICY title,
which a local set announces as `local:<track index>`.

# Broadcasting a set

`server.js` does not produce audio - it only tells the page which stream to play
and reads metadata back off it. To actually put a loaded set on air, run a
source client against icecast:

```
node broadcast.js [--loop] [--start=<track number>]
```

It streams the loaded set into `stream_ip` as one continuous connection and
updates the ICY title as each track comes up. Skip to the next track with
`kill -USR1 <pid>`; the pid is printed on startup.

To try the whole chain locally, run icecast with the development config, and
point `stream_ip` at it:

```
docker run -d --rm --name engine_radio_icecast -p 8000:8000 \
    -v "$PWD/dev/icecast.xml:/etc/icecast2/icecast.xml:ro" moul/icecast
```

Then set `stream_ip` to `http://localhost:8000/stream` and fill in
`icecast_source_password` / `icecast_admin_password` to match `dev/icecast.xml`.

