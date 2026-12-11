# Physical phone playback check

Use the Samsung A57 and a PC on the same station. Record the device model, OS, browser version, network, station build and audio output. Agree on an audible-offset tolerance for this release before the run. Keep hardware and microphone placement consistent when comparing builds.

1. **Record on one clock.** Feed two close microphones into a stereo recorder or audio interface. Put the PC speaker on the left channel and the phone speaker on the right. Use equal speaker-to-microphone distances and enough separation or shielding to isolate each device. Disable Bluetooth for the built-in speaker test. Record stereo PCM WAV or FLAC with fixed gain and no clipping. Speech or music with irregular transients works well.
2. **Check isolation.** Start one continuous recording. Capture at least two seconds with just the PC audible, then at least two seconds with just the phone audible. Note the recording times. The tool checks for at least 15 dB separation in both directions.
3. **Start and settle.** Leave the PC listening. Stop the phone, then tap Play and note the tap time and the first audible phone audio. Mark a 12-second window beginning when both are audible and another starting 30 seconds later. Record tap-to-audio time separately.
4. **Lock and return.** Lock the phone with audio playing for at least 45 seconds. Keep the recorder running. Mark a window while locked, then unlock and mark a window after the page returns. Listen through both transitions for silence, speed changes or skipped phrases. Repeat with an app switch. If a window changes speed, measure a later window as well and record the time to settle.
5. **Reconnect and stop.** Disconnect only the phone's network long enough for its audio to stop, then restore it. Note whether audio returns automatically, the time to return, and any tap required. Mark a window after playback resumes. During a second disconnection, press Stop and confirm it. Restore the network and check that the phone stays silent while the PC continues.

Run the tool locally with Python 3, FFmpeg and ffprobe. Replace the example times with seconds from the start of your recording. Each `--at` value starts one 12-second measurement.

```sh
python3 tools/phone-alignment.py speakers.wav --pc-only 2 --phone-only 8 --at 22 52 78 120 155 190
```

A positive offset means the phone sounded later than the PC. The tool compares short-time energy in the shared speech band, searches ±2 seconds in 5 ms steps, and reports the three section estimates and their weakest correlation. It checks that both speakers exceed the measured microphone bleed. Quiet, repetitive or unrelated audio, competing matches, or more than 25 ms variation between sections can give an inconclusive result. Inspect the recording for a real dropout or changing lag before repeating with a clearer signal.

Save the recording, the command output and a row per phase with its recording time, speaker offset, tolerance result and any audible interruption. Keep browser timing observations, such as displayed elapsed time or diagnostics captured during the run, in a separate column. Accept a run when the agreed offset holds in the required stable windows, audio continues during lock and app switching, the phone recovers on reconnect, and Stop keeps it silent. Mark unavailable or inconclusive measurements explicitly.
