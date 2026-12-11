settings.log.file := false
settings.log.stdout := true
# Use the native streaming WAV decoder for the talk channel, without file probing.
settings.decoder.mime_types.wav := list.append(settings.decoder.mime_types.wav(), ["audio/x-l8nite-talk"])
settings.harbor.bind_addrs := ["127.0.0.1"]
settings.server.socket := true
settings.server.socket.path := "/run/l8nite-tx/control.sock"
settings.server.socket.permissions := 0o660

credentials = environment.get("CREDENTIALS_DIRECTORY")
icecast_password = string.trim(file.contents("#{credentials}/icecast-source"))
microphone_password = string.trim(file.contents("#{credentials}/microphone"))
studio_password = string.trim(file.contents("#{credentials}/studio"))

off_air = "/var/lib/l8nite-tx/state/off-air"
enabled = ref(not file.exists(off_air))

library = "/var/lib/l8nite-tx/music"
music = playlist(id="music", mode="randomize", library)

def library_entries() =
  file.ls(absolute=true, recursive=true, sorted=true, library)
end

known_entries = ref(library_entries())

def reload_library(entries) =
  music.reload(empty_queue=true)
  known_entries := entries
end

def check_library() =
  entries = library_entries()
  if entries != known_entries() then
    reload_library(entries)
  end
end

thread.run(delay=15., every=15., check_library)

active_playlist = "/var/lib/l8nite-tx/playlists/active.json"
shuffled = {id="", revision="", repeat=true, tracks=([] : [string])}

def read_playlist_file(path) =
  let json.parse (selected : {id : string, revision : string, repeat : bool, tracks : [string]}) = file.contents(path)
  selected
end

def read_playlist() =
  if file.exists(active_playlist) then
    read_playlist_file(active_playlist)
  else
    shuffled
  end
end

selection = ref(try read_playlist() catch _ do
  log("Could not load the selected playlist, using the shuffled library.")
  shuffled
end)

remaining = ref(selection().tracks)
pending_repeat = ref(-1)
updating_playlist = ref(false)
selection_known = ref(true)

def next_ordered_track() =
  selected = selection()
  if updating_playlist() or selected.id == "" then
    null()
  else
    paths = list.filter(file.exists, remaining())
    wrapping = list.is_empty(paths) and selected.repeat
    paths = if wrapping then list.filter(file.exists, selected.tracks) else paths end
    if list.is_empty(paths) then
      null()
    else
      let [first, ...rest] = paths
      remaining := rest
      track = request.create(first)
      if wrapping then pending_repeat := request.id(track) end
      null(track)
    end
  end
end

ordered = request.dynamic(id="ordered_playlist", prefetch=1, next_ordered_track)

def ordered_track_started(_) =
  current = ordered.current()
  if null.defined(current) and request.id(null.get(current)) == pending_repeat() then
    pending_repeat := -1
  end
end

# Clear the pending repeat at the track boundary, while current() still identifies this request.
%ifversion >= 2.4
ordered.on_track(synchronous=true, ordered_track_started)
%else
ordered.on_track(ordered_track_started)
%endif

def clear_ordered_queue() =
  queued = ordered.queue()
  ordered.set_queue([])
  list.iter(request.destroy, queued)
end

def apply_playlist(selected) =
  previous = selection()
  updating_playlist := true
  selection_known := false
  selection := selected
  if selected.id != previous.id or selected.revision != previous.revision then
    clear_ordered_queue()
    if null.defined(ordered.current()) then ordered.skip() end
    remaining := selected.tracks
    pending_repeat := -1
  elsif previous.repeat and not selected.repeat and pending_repeat() >= 0 then
    # One request from the next round can already be buffered while the last track is playing.
    current = ordered.current()
    if not null.defined(current) or request.id(null.get(current)) != pending_repeat() then
      clear_ordered_queue()
      remaining := []
    end
    pending_repeat := -1
  end
  updating_playlist := false
  selection_known := true
end

live_tags = ref([])
live = input.harbor("studio", port=8005, user="source", password=studio_password, buffer=3.,
                    on_disconnect=fun () -> live_tags := [])
%ifversion < 2.4
live = insert_metadata(live)
%endif
def remember_live_tags(tags) =
  if tags != live_tags() then
    live_tags := tags
    # Harbor title updates need a programme track mark even on one DJ connection.
    live.insert_metadata(new_track=true, tags)
  end
end
%ifversion >= 2.4
live.on_metadata(synchronous=true, remember_live_tags)
%else
live.on_metadata(remember_live_tags)
%endif
rotation = switch(track_sensitive=false, [({selection().id != ""}, ordered), ({selection().id == ""}, music)])
radio = fallback(track_sensitive=false, [live, rotation])
# Keep the programme at unity between announcements and leave headroom during speech.
microphone = input.harbor("talk", port=8005, user="microphone", password=microphone_password,
                          buffer=0.25, max=1.5, timeout=3., replay_metadata=false)
music_weight = fun () -> if microphone.is_ready() then 0.25 else 1.0 end
mix = add(normalize=false, weights=[music_weight, {0.75}], [radio, microphone])
level_file = "/var/lib/l8nite-tx/state/master-level"
def read_level() =
  if file.exists(level_file) then
    max(0, min(100, int_of_string(default=100, string.trim(file.contents(level_file)))))
  else
    100
  end
end
master_level = ref(read_level())
def transmitter_level(arg) =
  value = string.trim(arg)
  if value == "" then
    "#{master_level()}"
  else
    level = int_of_string(default=-1, value)
    if level < 0 or level > 100 then
      "invalid"
    else
      try
        file.write(data="#{level}", level_file ^ ".tmp")
        file.move(force=true, level_file ^ ".tmp", level_file)
        master_level := level
        "ok"
      catch _ do
        "unavailable"
      end
    end
  end
end
bus = amplify(id="programme_master", override=null(), {float_of_int(master_level()) / 100.}, mix)
program = switch(track_sensitive=false, [({enabled()}, bus)])
publishing = ref(false)
broadcast_started_at = ref((null() : float?))

def remember_broadcast_start() =
  if enabled() and not null.defined(broadcast_started_at()) then
    broadcast_started_at := null(time())
  end
end

# strip track marks once so elapsed() counts every stereo sample frame passed
# to the continuous Ogg FLAC encoder, including across skips and DJ handovers.
let {track_marks=_, metadata=_, ...programme_audio} = source.tracks(program)
studio_mix = source(id="studio_mix", programme_audio)
transport = source(id="studio_transport", {audio=source.tracks(studio_mix).audio})

def current_automatic_source() =
  if selection().id == "" then music else ordered end
end

def sample_count(seconds) = int_of_float(seconds * 44100. + 0.5) end

def track_tag(name, tags) =
  value = string.trim(list.assoc(default="", name, tags))
  if value == "" then null() else null(value) end
end

encoder_zero = ref(0)
encoder_session = ref(0.)
cues = ref([])
last_closed_journal = ref([])
pending_cue = ref((null() : [(string * string)]?))

def cue_changed(tags) = pending_cue := null(tags) end
# Live title updates receive a fresh mark on the next frame. Do not assign
# their initial, unmarked metadata to the start of the preceding DJ song.
def cue_metadata(tags) = if not live.is_ready() then cue_changed(tags) end end

# The source has split the frame at its track mark. Its elapsed() is the
# exact number of samples *after* the mark, even for a mid-frame transition.
# Observe both counters downstream, after the mix has pulled this same frame.
def capture_cue() =
  tags = pending_cue()
  if null.defined(tags) then
    pending_cue := null()
    tags = null.get(tags)
    studio = live.is_ready()
    current = if studio then live else current_automatic_source() end
    length = current.duration()
    entry = {sample=sample_count(studio_mix.elapsed()) - sample_count(radio.elapsed()),
             title=track_tag("title", tags), artist=track_tag("artist", tags),
             path=if studio then null() else track_tag("filename", tags) end,
             duration=if length > 0. and length < infinity then null(length) else null() end}
    previous = list.filter(fun (cue) -> cue.sample != entry.sample, cues())
    cues := [entry, ...list.prefix(63, previous)]
  end
end

%ifversion >= 2.4
radio.on_track(synchronous=true, cue_changed)
radio.on_metadata(synchronous=true, cue_metadata)
transport.on_frame(synchronous=true, capture_cue)
%else
radio.on_track(cue_changed)
radio.on_metadata(cue_metadata)
transport = source.on_frame(transport, capture_cue)
%endif

def output_connected() =
  # Icecast opens on the first send. Its FLAC encoder starts on the next
  # input frame, so the end of the initiating frame is packet sample zero.
  encoder_zero := sample_count(studio_mix.elapsed())
  encoder_session := time()
  publishing := true
  remember_broadcast_start()
end

def output_disconnected() =
  if publishing() then
    last_closed_journal := [{session=encoder_session(), zero=encoder_zero(), cues=cues(), closedAt=null(time())}]
  end
  publishing := false
end

def broadcast_cues(arg) =
  if string.trim(arg) == "history" then
    current = if publishing() then
      [{session=encoder_session(), zero=encoder_zero(), cues=cues(), closedAt=null()}]
    else
      []
    end
    json.stringify(list.append(last_closed_journal(), current))
  elsif publishing() then
    json.stringify({session=encoder_session(), zero=encoder_zero(), cues=cues()})
  else
    "null"
  end
end

output.icecast(
  %ffmpeg(format="ogg", %audio(codec="flac", channels=2, samplerate=44100)),
  format="application/ogg",
  send_icy_metadata=false,
  host="127.0.0.1",
  port=8018,
  password=icecast_password,
  mount="/studio.ogg",
  name="L8Nite TX",
  public=false,
  fallible=true,
  on_connect=output_connected,
  on_disconnect=output_disconnected,
  transport
)

def transmitter_status(_) =
  if not enabled() then
    "stopped"
  elsif live.is_ready() then
    "studio"
  elsif current_automatic_source().is_ready() then
    "rotation"
  else
    "waiting"
  end
end

def enable_when(allowed) =
  was_enabled = enabled()
  if allowed() then
    enabled := true
    try
      if file.exists(off_air) then file.remove(off_air) end
      if publishing() then remember_broadcast_start() end
      "ok"
    catch err do
      enabled := was_enabled
      error.raise(err)
    end
  else
    "selected-expired"
  end
end

def transmitter_start(_) =
  enable_when(fun () -> true)
end

def transmitter_stop(_) =
  file.touch(off_air)
  enabled := false
  broadcast_started_at := null()
  "ok"
end

def transmitter_uptime(_) =
  if enabled() then json.stringify(broadcast_started_at()) else "null" end
end

def rotation_skip(_) =
  current = current_automatic_source()
  if enabled() and not live.is_ready() and current.is_ready() then
    current.skip()
    "ok"
  else
    "unavailable"
  end
end

def rotation_reload(_) =
  reload_library(library_entries())
  "ok"
end

def sync_library(_) =
  check_library()
  "ok"
end

def playlist_reload(_) =
  try
    apply_playlist(read_playlist())
    "ok"
  catch _ do
    updating_playlist := false
    "invalid"
  end
end

def scheduled_start(args) =
  try
    let json.parse (ticket : {revision : string, deadline : float}) = args
    def in_window() =
      at = time()
      at >= ticket.deadline - 60. and at < ticket.deadline
    end
    if not in_window() then "expired"
    else
      candidate = read_playlist_file("/var/lib/l8nite-tx/playlists/scheduled.json")
      if candidate.id == "" or candidate.revision != ticket.revision then "invalid"
      elsif not in_window() then "expired"
      else
        apply_playlist(candidate)
        enable_when(in_window)
      end
    end
  catch _ do
    updating_playlist := false
    "unconfirmed"
  end
end

def playlist_selection(_) =
  selected = selection()
  if selection_known() then
    json.stringify({id=selected.id, revision=selected.revision, repeat=selected.repeat})
  else
    "null"
  end
end

empty_track_identity = {path=(null() : string?), title=(null() : string?), artist=(null() : string?)}

def current_track_identity(automatic, expected) =
  # Only expose a stable current request from the source that supplied the timing.
  if null.defined(expected) and not live.is_ready() and automatic.id() == current_automatic_source().id() then
    actual = automatic.current()
    track = null.get(expected)
    if null.defined(actual) and request.id(track) == request.id(null.get(actual)) then
      filename = request.filename(track)
      tags = request.metadata(track)
      path = if string.match(pattern="^(/|[a-zA-Z]:[/\\\\])", filename) then null(filename) else null() end
      {path=path, title=track_tag("title", tags), artist=track_tag("artist", tags)}
    else
      empty_track_identity
    end
  else
    empty_track_identity
  end
end

def now_playing_time(_) =
  studio = live.is_ready()
  automatic = current_automatic_source()
  current = if studio then live else automatic end
  if enabled() and publishing() and current.is_ready() then
    track = if studio then null() else automatic.current() end
    elapsed = current.elapsed()
    duration = current.duration()
    if elapsed >= 0. and elapsed < infinity then
      duration = if duration > 0. and duration < infinity then null(duration) else null() end
      identity = if studio then
        {path=null(), title=track_tag("title", live_tags()), artist=track_tag("artist", live_tags())}
      else
        current_track_identity(automatic, track)
      end
      json.stringify({elapsed=elapsed, duration=duration, path=identity.path, title=identity.title, artist=identity.artist})
    else
      "null"
    end
  else
    "null"
  end
end

server.register(namespace="tx", "status", transmitter_status)
server.register(namespace="tx", "level", transmitter_level)
server.register(namespace="tx", "uptime", transmitter_uptime)
server.register(namespace="tx", "start", transmitter_start)
server.register(namespace="tx", "stop", transmitter_stop)
server.register(namespace="tx", "skip", rotation_skip)
server.register(namespace="tx", "reload", rotation_reload)
server.register(namespace="tx", "sync_library", sync_library)
server.register(namespace="tx", "playlist", playlist_reload)
server.register(namespace="tx", "scheduled_start", scheduled_start)
server.register(namespace="tx", "selection", playlist_selection)
server.register(namespace="tx", "now", now_playing_time)
server.register(namespace="tx", "cues", broadcast_cues)
