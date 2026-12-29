/** The browser's own question before a page with unsaved changes is reloaded or closed; its words cannot be chosen. Moving on
 * within the site does not ask it, and some phones never do. */
const ask = (event: BeforeUnloadEvent) => {
  event.preventDefault()
  // Browsers from before 2024 ask only for this.
  event.returnValue = true
}

/** Asks from now on; what comes back stops it. */
export function warnBeforeLeaving() {
  window.addEventListener("beforeunload", ask)
  return stopLeaveWarning
}

/** For signing out, which must not leave the page on screen for the next person. */
export const stopLeaveWarning = () => window.removeEventListener("beforeunload", ask)
