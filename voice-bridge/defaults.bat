rem Voice Bridge replaces this file when it updates. Put your own choices in settings.bat instead.

rem Kokoro-FastAPI address on this laptop
set KOKORO_URL=http://localhost:8880
rem Voice used when a character has no Kokoro voice picked yet
set DEFAULT_VOICE=af_heart
rem Whisper model. small.en is quick and light (about 0.5-1GB VRAM).
rem More accurate but heavier: distil-large-v3 or large-v3-turbo
set WHISPER_MODEL=small.en
rem auto = use the GPU if it works, otherwise CPU. Or force: cuda / cpu
set WHISPER_DEVICE=auto
set BRIDGE_PORT=8881
rem Acted voices (after "Set up acted voices.bat"): 0 = don't start them
set ACTED_VOICES=1
rem 1 = always the same person. 0 = a little quicker and lighter, but the voice can drift
set ACTED_PIN=1
rem Kokoro voices that step in when acted voices can't
set BACKUP_WOMAN=bf_emma
set BACKUP_MAN=bm_george
rem 1 = look for a newer Voice Bridge at each start. 0 = never
set AUTO_UPDATE=1
