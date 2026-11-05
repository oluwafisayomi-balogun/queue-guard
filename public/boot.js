// Runs before the first paint, so someone already connected never sees the
// landing page flash by. It's only a hint about what to show first; /api/session
// decides who is connected.
try {
  if (localStorage.getItem('qg-connected')) document.documentElement.dataset.returning = ''
} catch {
  // No storage (private window): show the landing page, then swap if connected.
}
