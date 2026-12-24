/** No test asks a stranger's server. A test that needs an answer brings one. */

const real = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const { hostname } = new URL(input instanceof Request ? input.url : String(input));
  const isHere = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(hostname);
  return isHere ? real(input, init) : Promise.reject(new TypeError(`Tests run offline. Not asked: ${hostname}`));
};
