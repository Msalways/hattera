// Is connecting a phone something a person can finish today? It needs a
// published phone app and the service that gives a computer an address a phone
// can reach. Hattera has neither yet, so the app says "in development" instead
// of starting a setup that cannot end well. Set this to true when both exist:
// every screen and the terminal follow it.
//
// It says nothing about pairing another computer or browser with a server that
// has an address of its own; that works and stays.
export const PHONE_READY: boolean = false;
