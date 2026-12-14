export interface ImeKeyEvent {
  isComposing: boolean;
  keyCode: number;
}

export function isImeConfirmation(event: ImeKeyEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function canSubmitAgentMessage(isRunning: boolean, analysisGenerating: boolean): boolean {
  return !isRunning && !analysisGenerating;
}
