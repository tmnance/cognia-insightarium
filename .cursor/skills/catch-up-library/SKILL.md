---
name: catch-up-library
description: Catch up the Cognia Insightarium library by fetching missing X media and the full text of articles and threads, transcribing unread photos in this session, and tagging untagged bookmarks. Use when the user asks to fetch media, read or transcribe images, tag untagged items, catch up the library, or run the related LLM tagging prep work.
---

# Catch up library

Use this skill to bring saved bookmarks up to date. Fetching uses the local API. Image reading and tagging happen in **this Grok session**. Do not call the app's configured LLM.

Do not use:

- `POST /api/bookmarks/llm-tagging/auto`
- `POST /api/bookmarks/:id/media/read`
- `GET /api/bookmarks/llm-tagging/prompt`

Those routes call the configured tagging or vision model. Generate Prompt on the tagging page does the same prep work.

The backend must be running at `http://127.0.0.1:3001`. If it is not, start it with `npm run dev` from the repo root.

Run every helper command from the repo root:

```bash
node .cursor/skills/catch-up-library/scripts/catch-up.mjs <command>
```

## Sequencing

For one bookmark, keep this order:

1. Fetch media, including quoted or linked posts and video subtitles
2. Transcribe stored photos that still have no text
3. Tag only after that bookmark and its references have no unread photos

This session does one LLM step at a time, so transcription and tagging do not run together. Overlap only fetch with transcription of photos that are already stored:

1. Run `status`
2. Start `fetch` and leave it running
3. While fetch is in flight, run `pending-reads --skip-pending-fetch --scope untagged` and transcribe those photos
4. After fetch finishes, run `long-text` to store the full text of X articles and threads and download the images inside them (see below)
5. Run `pending-reads --scope untagged` and transcribe anything newly stored, including images from articles and threads
6. Tag ready untagged bookmarks in batches of 20
7. Run `pending-reads --scope tagged` and transcribe leftover photos on already tagged bookmarks
8. Run `npm run media:transcribe` from `backend/` to transcribe the speech in stored videos (see below)
9. Run `status` again and report the counts

Do not tag a bookmark while it still needs a media fetch, or while it or a quoted/linked post still has an unread photo. Videos get subtitle text during fetch when the post has a subtitle track, and do not need image reading. Most have none, so their speech is transcribed in a later step.

## Long text

`long-text` looks up each X bookmark that has not been checked yet and stores the full article, or the whole thread, in the bookmark's `longText` (`longTextSource` is `article` or `thread`). It does not call an LLM. Lookups are about two seconds apart, so a large backlog takes a while. It prints progress and can be run again at any time: bookmarks already checked are skipped. When the lookup service refuses requests, it waits two minutes and tries again, up to three times. If the result still has `stopped: "throttled"`, wait a while and run it again.

Images inside an article or thread are downloaded in the same run and stored as media items with `placement: "inline"`, on the saved post and on quoted or linked posts alike. `pending-reads` lists them with the other unread photos, so run it after `long-text`. Once an image has a reading, the API returns `longText` with that reading as a quoted block right after the image's link.

## Transcribe videos

`npm run media:transcribe`, run from `backend/`, turns the speech in stored videos into text with whisper.cpp on this Mac. It does not call an LLM and sends nothing out. It takes videos that have no text yet, shortest first, stores the transcript in the media item's `text` with `textSource: "speech"`, and marks silent clips so they are not tried again. It needs `whisper-cli` and `ffmpeg` on the PATH and the model files in `backend/data/models/whisper/` (the README has the setup). Add `-- --limit 10` to do a few at a time. It can be stopped and run again.

## Transcribe photos

`pending-reads` downloads each unread photo and prints `bookmarkId`, `mediaId`, and `filePath`.

For each photo:

1. Read `filePath` with the image-capable Read tool
2. Write a transcript with the same rules as the app's image reader:
   - If the image is mostly text, transcribe it as Markdown. Keep paragraph breaks. Use Markdown headings for visible headings. Render highlighted or emphasized text as **bold**. Do not describe the screenshot.
   - If the image is not mostly text, reply with one short sentence describing what it shows.
   - Do not add a preamble.
3. Save the transcript to a text file, then:

```bash
node .cursor/skills/catch-up-library/scripts/catch-up.mjs save-reading <bookmarkId> <mediaId> --text-file <path>
```

Skip a photo only if the file cannot be read. Do not invent a transcript.

## Tag untagged bookmarks

1. Run `pending-tags --limit 20`
2. If `bookmarkCount` is 0, stop tagging. `blockedCount` means some untagged bookmarks still need fetch or transcription.
3. Assign tags from the provided tag list. Use only those slugs. Prefer missing a weak match over guessing. If nothing clearly matches, use an empty `tags` array.
4. Write a JSON array only, with this shape:

```json
[
  { "bookmarkId": "bookmark-id-1", "tags": ["tag-slug-1", "tag-slug-2"] },
  { "bookmarkId": "bookmark-id-2", "tags": [] }
]
```

5. Apply it:

```bash
node .cursor/skills/catch-up-library/scripts/catch-up.mjs apply-tags --file <path>
```

6. Repeat until `pending-tags` returns no ready bookmarks.

Use each bookmark's caption, media text, and quoted or linked posts. `bookmarkId` must match the `id` in the batch.

## Report

When finished, report:

- media fetch examined / downloaded / failed
- long text: articles and threads stored, and how many bookmarks are still unchecked
- videos transcribed / with no speech / failed
- photos transcribed
- bookmarks tagged
- untagged bookmarks still blocked
- posts no longer on X (`goneFromXCount` in `status`): these keep only what was saved before they went
- any fetch, read, or apply errors
