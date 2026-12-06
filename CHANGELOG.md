# Changelog

## [0.2.2]

### Fixed

- Preserve distinct ordered HTTP route pipelines sharing a handler across import, editing, export, and reimport.
- Reject ambiguous route graphs instead of flattening branches or assigning one route's steps to another.

### Compatibility

- Preserve ordinary dependency and router fan-out, supported legacy single-route graphs, and the 0.2 parser return/error contract.
- Retain bundled YAML security guards and existing package exports, peers, and dependency pins.
