// Entry point of a spawned test daemon: arm the crash points, then run the real service bootstrap.
import './durable-crash-points.mts'

await import('./daemon-resource-fixture.mts')
