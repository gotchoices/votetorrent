/**
 * bootstrap-relays.ts — the relays this app build carries (bootstrap.config.json), as a network
 * created on this phone records them.
 *
 * A new network's relays are the build's bootstrap relays: the officer no longer types them on
 * Create Network. They are the same list the phone's node reserves through
 * (CadreNodeProvider's CONTROL_RELAY_ADDRS), so the relays a network records are always ones its
 * founding phone actually uses, and joiners receive them with the network. A build without a usable
 * relay cannot create a network.
 */
import bootstrapConfigDoc from '../../bootstrap.config.json';
import { readBootstrapConfig } from './bootstrap-config';
import { normalizeRelayAddresses } from '../utils/relayAddressValidation';

/** The build's relay addresses, normalized; empty when the build has none. */
export const BOOTSTRAP_RELAYS: readonly string[] = normalizeRelayAddresses([...readBootstrapConfig(bootstrapConfigDoc).addrs]);
