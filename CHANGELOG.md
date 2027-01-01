# Changelog

All notable changes to this project will be documented in this file. See [commit-and-tag-version](https://github.com/absolute-version/commit-and-tag-version) for commit guidelines.

## [0.2.0](https://github.com/seepine/cache/compare/v0.1.6...v0.2.0) (2027-01-01)


### Bug Fixes

* **cache:** separate lock keys and scope clear by namespace ([c2d5a0e](https://github.com/seepine/cache/commit/c2d5a0ec7e50608b38b810a08d3e48eecce369d0))
* **lock:** preserve async context for queued lock callbacks ([49ba133](https://github.com/seepine/cache/commit/49ba13348b77b769dc2791bc78eb86e5a7417f7e))
* **test:** stabilize sleep test against early timer firing in CI ([c641593](https://github.com/seepine/cache/commit/c641593b4d915c6eee1accae06fa4fd8023984d4))

## [0.1.6](https://github.com/seepine/cache/compare/v0.1.5...v0.1.6) (2026-08-28)


### Bug Fixes

* **file:** hash filenames for long cache keys ([0ffa6e2](https://github.com/seepine/cache/commit/0ffa6e251451a09bcba9f96dee6895f7084fd1cd))

## [0.1.5](https://github.com/seepine/cache/compare/v0.1.4...v0.1.5) (2026-08-27)


### Features

* **file:** support binary cache values safely ([215e6e9](https://github.com/seepine/cache/commit/215e6e959a553c4bd4c373ccc6070731f4aef112))

## [0.1.4](https://github.com/seepine/cache/compare/v0.1.3...v0.1.4) (2026-08-15)


### Features

* add file adapt ([f487d14](https://github.com/seepine/cache/commit/f487d141f37a409ee0be22b02c96032dba8be15e))
* add Keys type of Cache ([8f5902b](https://github.com/seepine/cache/commit/8f5902b2336f1d973562bba7333a8883625c2fe5))

## [0.1.3](https://github.com/seepine/cache/compare/v0.1.2...v0.1.3) (2026-03-15)


### Features

* Add AGENTS.md document, outlining the project structure, technology stack, and coding standards ([2bf72fe](https://github.com/seepine/cache/commit/2bf72fe63d958fa6e5988eb4b0d47f72b282da94))

## [0.1.2](https://github.com/seepine/cache/compare/v0.1.1...v0.1.2) (2026-03-11)


### Bug Fixes

* update lock options and improve watchdog logic ([84fc242](https://github.com/seepine/cache/commit/84fc24293b0276a9df457fe95d619489049fb30f))

## 0.1.1 (2026-03-11)


### Features

* init cache pkg with memory/redis caching and local/distributed locking ([b71d16c](https://github.com/seepine/cache/commit/b71d16cc84a0033cf420cbbf5b57a83639139702))
