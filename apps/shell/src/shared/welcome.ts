export const INTRO_CLAIM = "mars:claim-welcome-intro";
export const INTRO_PRESENT = "mars:present-welcome-intro";
export const INTRO_SEEN = "mars:finish-welcome-intro";
export const HELP_REPLAY = "mars:help-replay-intro";
export const HELP_SAMPLE = "mars:help-recorded-sample";

export type WelcomeApi = {
  claim(): Promise<boolean>;
  present(): Promise<void>;
  finish(): Promise<void>;
  onReplay(run: () => void): () => void;
  onSample(open: () => void): () => void;
};
