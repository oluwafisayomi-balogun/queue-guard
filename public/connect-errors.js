// What went wrong while connecting to Buffer. The server sends back only a
// code (/?error=cancelled), and the words live here: showing the text from the
// address itself would let anyone write a message on our page with a link.
const CONNECT_ERRORS = {
  cancelled: 'Buffer was not connected, because access was not approved. Connect again when you are ready.',
  refused: 'Buffer turned the connection down. Please try again.',
  expired: 'That login took too long or was already used. Please connect again.',
  busy: 'Too many tries to connect from this network. Try again in 15 minutes.',
  exchange: 'Buffer could not complete the connection. Please try again.',
  save: 'Connected to Buffer, but could not save the connection. Please try again.',
  wrong_host: "Connecting only works from Queue Guard's main address. Open it there and try again.",
  disabled: 'Connecting is turned off on this copy of Queue Guard.',
}

// null for a code we never send, so a made-up one shows nothing.
export const connectError = (code) => (Object.hasOwn(CONNECT_ERRORS, code) ? CONNECT_ERRORS[code] : null)
