/**
 * Start-up failure display: replaces the blank page with the error message.
 */

/** Shows `error` in the #fatal-error element (created when missing) and logs it. */
export function showFatalError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(error);

  let box = document.getElementById('fatal-error');
  if (!box) {
    box = document.createElement('div');
    box.id = 'fatal-error';
    document.body.append(box);
  }
  const heading = document.createElement('h1');
  heading.textContent = 'The prototype could not start';
  const detail = document.createElement('pre');
  detail.textContent = message;
  box.replaceChildren(heading, detail);
  box.hidden = false;
}
