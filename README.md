# Teacher Notes

Live site: https://dateen34.github.io/note-taking-/

A website that records class on your Chromebook, keeps only your teacher's voice, and turns what they said into organized notes.

- Runs completely in the browser. No extensions, no API keys, no accounts, no server.
- Your computer doesn't need to be on. Once the site is online, the Chromebook does all the work.
- Audio never leaves the device. After the first visit it even works offline.

## Put it online for free (GitHub Pages, about 5 minutes)

1. Make a free account at github.com if you don't have one.
2. Click **New repository**. Name it something like `teacher-notes`, set it to **Public**, and create it.
3. On the new repo page, click **uploading an existing file**. Drag in everything inside this folder (index.html, app.js, worker.js, style.css, recorder-worklet.js, and the `lib`, `vendor` and `models` folders). Click **Commit changes**.
   - Every file is under 15 MB, so the website uploader accepts them. If it times out, upload the `models` folder in a second round.
4. Go to **Settings > Pages**. Under "Build and deployment", pick **Deploy from a branch**, branch **main**, folder **/ (root)**, then **Save**.
5. Wait a minute or two. Your site is at `https://YOUR-USERNAME.github.io/teacher-notes/`. Open that on the Chromebook and bookmark it.

Other free hosts work too, since it's just static files: Netlify (drag the folder onto their "Drop" page) or Cloudflare Pages.

The site has to be served over https (GitHub Pages does this). Opening index.html straight from a USB stick or Downloads folder won't work, because browsers block the microphone and background worker for local files.

## How to use it

1. **Teacher voice (once).** Open the site, go to tab 1, press record, and have your teacher read the 8 lines on screen (about 30 seconds) close to the Chromebook. Press stop.
2. **Check the filter.** Still on tab 1, press "Start check" and have your teacher talk, then a classmate. Teacher should show green, classmates red. If classmates show green, raise "Filter strictness". If your teacher shows red, lower it.
3. **Record class.** Tab 2, type the class name, press the big red button. Leave the tab open and the lid open. The page tries to keep the screen awake.
4. **Notes.** Press stop at the end. It finishes the last bit and shows your notes: things to remember for tests, homework and due dates, definitions, key terms, a section per topic, questions the teacher asked, and the full teacher-only transcript.
   - **Copy notes** or **Download** saves them as text.
   - **Copy for an AI chat** copies the transcript with a ready-made prompt, so you can paste it into Claude (or any chat) for fancier notes and practice questions.
   - The slider on the notes page redoes the filtering if lines are missing or classmates got in.
   - **Download recording** saves the raw audio, in case you want it later.

Notes are saved in the browser on that Chromebook (tab 3 lists them). The teacher's voice profile can be saved to a file and loaded on another device from tab 1 ("Strictness and backup").

You can also run a recording you made some other way (phone, voice recorder) through the filter with "Already have a recording?" on tab 2.

## What to expect (honest limits)

- **First load downloads about 60 MB** (the voice filter and speech-to-text models). After that the browser keeps them, so later visits load fast and work offline.
- **Speed.** It processes while you record. On a fast computer it keeps up in real time. A slow Chromebook may fall behind during class; nothing is lost, it just needs a few extra minutes after you press stop. The "still to process" counter shows how far behind it is.
- **Accuracy in a noisy room.** The voice filter is good at telling voices apart (in testing, the teacher scored around 0.6 to 0.9 and other voices 0.0 to 0.3), but when a classmate talks over the teacher, that moment can get dropped or partly let through. The speech-to-text model is small so it can run on a Chromebook, and it will misspell some words, especially with lots of background noise. Sit close to the teacher if you can.
- **Keep the tab open and the lid open.** If the Chromebook sleeps, recording stops.
- **School settings.** If the school blocks microphone access for websites, the site will tell you the mic is blocked; that's a school setting, not something the site can get around.

## What's inside

| File | What it does |
| --- | --- |
| index.html, style.css, app.js | The page you see |
| recorder-worklet.js | Grabs microphone audio |
| worker.js | Runs the models in the background so the page stays smooth |
| lib/dsp.js | Audio math (spectrograms) |
| lib/engine.js | Speech detection, teacher-voice matching, speech-to-text |
| lib/notes.js | Turns the transcript into organized notes (no AI service) |
| vendor/ort | ONNX Runtime Web (runs the models in the browser) |
| models | Silero VAD (speech detector), CAM++ (voice matching, from 3D-Speaker), Whisper tiny.en (speech-to-text, from OpenAI via sherpa-onnx), split into parts under 15 MB |

All models are open source (MIT or Apache 2.0).
