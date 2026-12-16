// A preview borrows the audio output. Only the session which lent it can resume.
// One lease covers consecutive samples (including the browser's native controls).
type MainAudio = { playing: () => boolean; toggle: () => Promise<void> };
let main: MainAudio | undefined;
let borrower: HTMLAudioElement | undefined;
let resume: MainAudio | undefined;
let pausing: Promise<void> | undefined;
let detach = () => {};

export function bindNarration(source: MainAudio) {
  main = source;
  return () => {
    if (main !== source) return;
    main = undefined;
    cancelPreview();
  };
}

export function cancelPreview() {
  resume = undefined;
  detach();
  borrower?.pause();
  borrower = undefined;
}

export function trackPreview(audio: HTMLAudioElement) {
  if (borrower === audio) return;
  detach();
  borrower?.pause();
  borrower = audio;
  if (!resume && main?.playing()) {
    resume = main;
    pausing = main.toggle().catch(() => { resume = undefined; });
  }
  const finish = async (event: Event) => {
    if (borrower !== audio || (event.type === 'pause' && !audio.paused)) return;
    detach();
    borrower = undefined;
    await pausing;
    if (borrower) return;
    const previous = resume;
    resume = undefined;
    if (previous && previous === main && !previous.playing()) await previous.toggle().catch(() => undefined);
  };
  const events = ['ended', 'pause', 'error', 'emptied', 'abort', 'preview-failed'];
  for (const event of events) audio.addEventListener(event, finish);
  detach = () => { for (const event of events) audio.removeEventListener(event, finish); };
}

export async function playPreview(audio: HTMLAudioElement) {
  trackPreview(audio);
  try {
    await audio.play();
  } catch (error) {
    if (borrower === audio) audio.dispatchEvent(new Event('preview-failed'));
    throw error;
  }
}
