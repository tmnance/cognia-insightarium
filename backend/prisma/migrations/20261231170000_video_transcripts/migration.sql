-- When speech-to-text last ran on a video. Set whether or not speech was found,
-- so a silent clip is not transcribed again.
ALTER TABLE "BookmarkMedia" ADD COLUMN     "transcribedAt" TIMESTAMP(3);
