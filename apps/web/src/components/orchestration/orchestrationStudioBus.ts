type StudioListener = (open: boolean) => void;
type DispatchHandler = (prompt: string) => boolean;

let studioOpen = false;
const listeners = new Set<StudioListener>();
let activeDispatcher: DispatchHandler | null = null;

export function isOrchestrationStudioOpen(): boolean {
  return studioOpen;
}

export function setOrchestrationStudioOpen(open: boolean): void {
  if (studioOpen === open) return;
  studioOpen = open;
  for (const listener of listeners) {
    listener(studioOpen);
  }
}

export function openOrchestrationStudio(): void {
  setOrchestrationStudioOpen(true);
}

export function subscribeOrchestrationStudio(listener: StudioListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerOrchestrationDispatcher(handler: DispatchHandler): () => void {
  activeDispatcher = handler;
  return () => {
    if (activeDispatcher === handler) {
      activeDispatcher = null;
    }
  };
}

export function dispatchPipelinePrompt(prompt: string): boolean {
  return activeDispatcher ? activeDispatcher(prompt) : false;
}
