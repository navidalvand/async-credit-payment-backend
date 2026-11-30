// Persist a V8 snapshot before Nest re-emits SIGTERM during graceful shutdown.
// A second snapshot may be emitted on normal exit; c8 merges execution counts.
const { takeCoverage } = require('node:v8');
if (process.env.NODE_V8_COVERAGE) {
  process.on('SIGTERM', () => takeCoverage());
  process.on('SIGINT', () => takeCoverage());
}
