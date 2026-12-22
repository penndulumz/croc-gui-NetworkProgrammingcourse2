/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface CrocRuntimeConfig {
  bridgeURL?: string;
  localDualRelayURL?: string;
  relayAddresses?: string[];
  relayPassword?: string;
  /**
   * True when `relayAddresses` is the LAN Host's embedded Croc relay. It is
   * advertised on loopback and is reachable only through the host's Bridge
   * Server, so native direct TCP must not be used for it.
   */
  embeddedRelay?: boolean;
}

declare global {
  interface ImportMetaEnv {
    readonly VITE_CROCFLOW_BRIDGE_ORIGIN?: string;
  }

  interface Window {
    __CROC_RUNTIME_CONFIG__?: CrocRuntimeConfig;
  }
}

export {};
