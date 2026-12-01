// Test support for notary.test.ts: listens on the socket path given as argv[2] and stays up until it is killed.
// A listener that is closed unlinks its socket file; a killed one leaves it behind, which is the file a killed daemon
// leaves (the stale socket the daemon's start has to tell from a served one).
import { createServer } from "node:net"

createServer().listen(process.argv[2])
