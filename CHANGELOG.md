# Changelog

## [1.6.0-beta.2] - 2026-12-23

### **Important: Updating from 1.5.3**
- After updating, restart Node-RED and fully reload the editor before opening nodes or deploying changes. Otherwise, a saved instance selection may be cleared.

### **Fixed**
- Preserve the configured sendTo instance when the editor cannot load the instance list

## [1.6.0-beta.1] - 2026-12-22

### **Improved**
- Isolated connections and subscriptions by `iob-config` profile, including profiles sharing the same host and port

### **Fixed**
- Improved connection recovery and subscription cleanup, queue timeouts, OAuth cleanup, and write-timeout verification

## [1.5.3] - 2026-12-22

### **Improved**
- Updated TreeView, editor tabs, and helper text to use Node-RED theme colors for readable light and dark editor themes

### **Changed**
- Updated `ws` to 8.23.4 and `semver` to 7.8.6, including patched Express 4 transitive dependencies

## [1.5.2] - 2026-10-21

### **Fixed**
- TLS certificate errors (e.g. self-signed certificate with verification enabled) are no longer retried; they are treated as permanent and reported once
- Nodes (`iob-in`, `iob-inobject`, `iob-log` and others) now show "Auth failed" instead of staying in "Retrying..." after a certificate error

## [1.5.1] - 2026-10-05

### **Fixed**
- Escaped dynamic object IDs, labels, and search text in the shared TreeView to prevent HTML injection in the Node-RED editor
- Preserved `0` percentile and quantile values from node configuration and message overrides
- Fixed the `silly` log level so its zero threshold includes all log messages and `msg.log.level` preserves the numeric value `0`
- Kept distinct wildcard subscriptions unless coverage can be confirmed, preventing valid state patterns from being skipped

### **Improved**
- Removed redundant child-list scans while building TreeView hierarchies
- Reused existing match and ancestor markers when filtering TreeView searches instead of recursively rescanning descendants
- Cleared operation timeout timers after success, failure, or timeout

### **Changed**
- Updated `dayjs`, `express`, and `ws` to patched compatible versions
- Restricted npm publishing to stable releases; prereleases remain available as GitHub pre-releases

## [1.5.0] - 2026-10-05

### **Changed**
- Added an `iob-config` option to control acceptance of self-signed TLS certificates. Self-signed certificates remain accepted by default for compatibility; disable the option to verify certificates and hostnames.

## [1.4.2] - 2026-07-11

### **Changed**
- Updated `express` dependency
- Migrated npm publishing workflows to Trusted Publishing (OIDC)

## [1.4.1] - 2026-07-09

### **Changed**
- Updated dependencies

## [1.4.0] - 2026-05-15

### **Added**
- New **WS ioB delObj** node for deleting ioBroker objects via WebSocket
  - Supports single and recursive deletion (`msg.recursive`)
  - Supports maintenance mode for non-standard/invalid IDs (`msg.maintenance`)

### **Fixed**
- `iob-in`: tombstone/delete events (null state) during recursive object deletion are now handled as debug messages instead of warnings

## [1.3.6] - 2026-05-09

### **Added**
- Added full `sendToHost` support in **WS ioB sendTo** for host-level commands via `msg.host`
- Added host log command handling and response normalization for `getLogs`, `getLogFiles`, and `getLogFile`
- Added new `sendToHost` examples in `examples/iob-sendto.json` (active logs, log file list, specific log file)

### **Changed**
- Standardized inObj documentation naming
- Updated README documentation links (English and German) for **WS ioB inObj**
- remove token expiry warning and session duration references from README and troubleshooting guide
- Extended **WS ioB sendTo** documentation with host command usage and dynamic payload guidance

### **Fixed**
- Corrected `iob-history` node help output field from `msg.adapter` to `msg.instance` to match runtime behavior and documentation
- Fixed invalid JSON in the `Temperature History` sendTo example by switching to JSONata-based dynamic timestamps

## [1.3.5] - 2026-04-15

### **Changed**
- Extended profile auto-selection so the only existing `iob-config` is still selected automatically, while multiple profiles now use the one marked as default
- Unified auto-selection notification text across node editors and distinguish between single-profile and default-profile selection
- Changed `iob-setobject` to use `merge` instead of `replace` as the default write mode to reduce the risk of accidentally overwriting complete object definitions
- Dynamic token expiry handling now uses `tokenInfo` when available. This requires `admin`, `web`, or `ws` adapter versions that include `@iobroker/socket-classes >= 2.3.1`.

### **Added**
- Added a `Use as default profile` option to `iob-config` so one profile can be chosen for automatic selection when multiple profiles exist

## [1.3.4] - 2026-04-01

### **Changed**
- Token renewal now refreshes the existing ioBroker session in place via `updateTokenExpiration` instead of creating a parallel WebSocket session for handover

### **Fixed**
- Removed renewal races caused by session swapping and early non-ready transitions during token refresh
- `iob-in` smart-filter baselines are now loaded only after a subscription is fully established, preventing startup `No ready connection` noise and preserving correct `changes with baseline` behavior
- `initial` values and smart-filter baseline preloads now work correctly together during startup and reconnect without duplicate WebSocket requests

## [1.3.3] - 2026-03-27

### **Fixed**
- Hardened connection and recovery coordination by reducing duplicate retry noise and fixing node counter desync/drift across server switches and re-registrations
- Improved token refresh handover so old connections are closed only after completed resubscription on the new session
- Removed duplicate resubscription trigger paths and duplicate subscribed-state sync notifications for consolidated multi-state patterns
- Improved token-renewal failure cleanup to reliably close stale old sockets after socket swap

## [1.3.2] - 2026-03-21

### **Changed**
- Refactor: remove dead code and consolidate manager duplications
  - Remove `getBulkStates()`
  - Remove unused ManagerHelpers factories
  - Remove `process.removeAllListeners()` block from WebSocketManager
  - Remove `fetchAndDeliverInitialValue()`
  - Remove duplicate `matchesPattern()` in OperationManager
  - `filterObjectsByPattern()` now delegates to `filterObjectsByType()`
  - Simplify `destroy()` in all four managers

## [1.3.1] - 2026-03-17

### **Changed**
- General documentation and example updates for iob-setobject

## [1.3.0] - 2026-03-17

### **Added**
- **New iob-setobject node for writing object definitions**
  - Write and modify ioBroker object definitions (metadata) directly
  - For:
    - Modifying instance configurations
    - Updating object properties (`common.name`, `common.role`, etc.)

### **Improved**
- **TreeView object selection**
  - Objects with children can now be selected if they represent actual ioBroker objects (e.g., `system.adapter.mqtt.0`)
  - Fixed parent nodes being incorrectly marked as non-expandable when child objects are loaded
  - Selection now based on whether object has a complete definition, not just tree position
- **Admin instance now available in iob-sendto**
  - Admin instance (e.g., `admin.0`) now appears in instance dropdown for sendTo commands
  - Enables direct use of admin commands like `sendToHost` for instance management

## [1.2.1] - 2026-02-03

### **Fixed**
- **WebSocketManager interference with other Node-RED modules**
  - Removed global `process.on('uncaughtException')` and `process.on('unhandledRejection')` event handlers that were intercepting errors from other plugins
- **Remove Node-RED peerDependency**
- **Add step to install semver in npm-publish workflow**

## [1.2.0] - 2025-12-11

### **Fixed**
- **Runtime error in iob-in node**
  - Fixed `TypeError: NodeHelpers.setMessageProperty is not a function` by using `RED.util.setMessageProperty` directly
- **WebSocket handshake headers**
  - Skip default ports (80/443) when setting Host/Origin so ioBroker accepts default-port connections
  - Use module-local WebSocketClass during destroy cleanup to close sockets when global WebSocket is unavailable
- **Race condition during SSL configuration changes**
  - Fixed issue where toggling SSL in iob-config required two deploys to reconnect
- **Message property (dot-notation) support**
  - Fixed a bug where configured properties like `payload.downloads` could be written as literal keys (e.g. `msg["payload.downloads"]`). Nested properties are now created and updated correctly.
  - Updated nodes to use the centralized helpers: `iob-out`, `iob-get`, `iob-getobject`, `iob-in`, `iob-inobject`, `iob-log`, `iob-history`
- **Robust authentication & connection logging**
  - AuthManager and ConnectionManager now log full error objects/stacks when error messages are empty (helps diagnose AggregateError/ECONNREFUSED cases)
- **Retry classification for transient connection failures**
  - ErrorClassifier is extended to inspect Error objects (code/name/message/stack and AggregateError.errors) and treats ECONNREFUSED/AggregateError network failures as retryable so RecoveryManager schedules retries for transient connection issues
- **Auth retry with grace period and cleaner error logging**
  - Simplified error classification: all errors retryable with backoff
  - Auth errors: 3 retries with 30s delay for credential fixes
  - Suppress subscribe errors during connection failures
  - Detect all config changes, not just port changes

## [1.1.4] - 2025-10-30

### **Improved**
- **Code quality and maintainability**
  - Updated dayjs dependency to 1.11.0
  - Replaced magic numbers with named constants in recovery-manager.js (retry timing, backoff delays, timeouts)

## [1.1.3] - 2025-10-30

### **Fixed**
- **Graceful handling of missing credentials in config node**
  - Prevents runtime errors when username/password aren't configured
  - Keeps connections anonymous when credentials fields are left blank
- **Fixed logger reference in operation-manager**
  - Corrected `this.logger` to `this.log` in bulk state operations

## [1.1.2] - 2025-09-10

### **Fixed**
- **Corrected lastchange timestamp behavior in iob-out node**
  - Removed manual `lc` (lastchange) timestamp override that was incorrectly updated on every write
  - ioBroker now properly manages `lc` timestamp, only updating when value actually changes

## [1.1.1] - 2025-08-14

### **Security**
- Hardened validation for /iobroker/ws/objects endpoint query parameters
  - Removed unsafe direct toString() usage on attacker-controlled values
  - Enforced strict extraction of primitive string values (supports first string in repeated params)

## [1.1.0] - 2025-08-11

### **Added**
- **Custom timestamps support for iob-out node**
  - New `msg.ts` property allows setting custom timestamps for historical data
  - Timestamp must be milliseconds since Unix epoch
  - `ts` uses custom timestamp, `lc` (last changed) always uses current time
  - Backward compatible - uses current time if not specified
  - Updated documentation with examples and usage notes
- **Custom settings automation for iob-out node**
  - **Automatic custom settings configuration**: Enable adapter-specific configuration for created objects via new Custom Settings tab
  - **Template-based setup**: Pre-configured templates for sensors, switches, energy meters, and temperature sensors
  - **Message-based override**: Dynamic custom settings configuration via `msg.customSettings`
  - **Multiple adapter support**: Configure multiple adapters (history, influxdb, sql, mqtt-client, etc.) per object
  - **Built-in validation**: JSON validation and configuration preview

### **Improved**
- **Tree View UI/UX enhancements**
  - **Auto-scroll to selected state**: Tree view automatically scrolls to show pre-selected states when opened
  - **Optimized status positioning**: Status messages now display compactly next to action buttons instead of taking full width
  - **Selected state display**: Currently selected state ID is now shown next to the "State ID/Pattern" label for better visibility
  - **Dynamic layout handling**: Label text wrapping adjusts automatically between tree view and manual input modes
  - **Improved spacing**: Better visual separation between UI elements for enhanced usability
- **Editor TreeView performance**
  - Uses lightweight /iobroker/ws/objects (+type=state) instead of /ws/states → smaller payloads and faster load
- **iob-out instances picker**
  - Uses /iobroker/ws/instances to suggest all available instances (via datalist and dropdown)
- **Enhanced iob-out node configuration**
  - **Three-tab interface**: Basic, Object Creation, and Custom Settings Configuration tabs for better organization
  - **Live configuration preview**: Preview of custom settings with JSON validation
  - **Comprehensive help**: Built-in documentation for all adapter custom settings
  - **Status indicators**: Node status now shows active features
- **Consistent use of utils/helpers across nodes**
  - Unified value formatting via NodeHelpers.formatValueForStatus (iob-get, iob-out)
  - Standardized cleanup via NodeHelpers.handleNodeClose (iob-inobject)
  - iob-config now uses Logger utility instead of console/RED.log
  - Removed minor import/duplication leftovers

### **Changed**
- **Terminology standardization: "instance" over "adapter"**
  - UI labels and documentation now consistently use "instance" when referring to ioBroker instances

### **Fixed**
- **Subscription management for iob-in**
  - Consolidates overlapping patterns to minimize WS subscriptions
  - Prevents duplicate subscribe calls via per-server active tracking
  - Unsubscribes obsolete consolidated patterns when broader ones arrive
- **iob-sendto and iob-history no longer accept or emit `msg.adapter`**
  - Use `msg.instance` exclusively for specifying/returning the target instance
  - Replace all flow usages of `msg.adapter` with `msg.instance`

## [1.0.2] - 2025-08-06

### **Fixed**
- **Documentation link corrections**
  - Removed incorrect/irrelevant external documentation link from iob-sendto node
  - Maintained correct alias documentation link in iob-getobject node

## [1.0.1] - 2025-08-04

### **Improved**
- **Documentation consistency and external references**
  - Standardized HTML formatting across all node documentation files
  - Unified tag usage
  - Added external documentation links:
    - IANA timezone database for time zone references
    - Day.js format documentation for timestamp formatting
    - Admin configuration and alias setup documentation
    - State roles and data point type references
  - Enhanced help sections with better formatting and structure

## [1.0.0] - 2025-08-01

### 🎉 **First Stable Release**
This marks the first stable release of node-red-contrib-iobroker

#### **Complete Feature Set**
- 8 nodes covering all essential ioBroker integrations
- WebSocket connection management with automatic recovery
- Comprehensive error handling and logging integration

#### **Production-Ready Architecture**
- Robust connection management with graceful reconnection
- Memory-efficient resource cleanup and management
- Performance optimizations for large-scale deployments

#### **Breaking Changes**
- None - backward compatible with all versions > 0.13

#### **Migration from 0.x**
- No configuration changes required
- Automatic upgrade of existing flows
- All existing features preserved

## [0.15.2] - 2025-07-31

### **Changed**
- **Input priority for iob-get node**: Configured state ID now has highest priority
  - Priority order: 1. Configured state ID, 2. msg.objects, 3. msg.topic
  - Ensures consistent behavior when node configuration is set

## [0.15.1] - 2025-07-31

### **Added**
- **Batch State Retrieval**: iob-get node now supports batch processing of multiple states
  - Auto-detection of input formats (single state, array, or getObject output)
  - Alias support with automatic extraction of aliased states
  - Compatible output format aligned with iob-in grouped messages

### **Changed**
- **UI improvements and code optimization**
  - Tab-based configuration UI for iob-out node with conditional sections
  - Object creation properties moved to separate tab
  - Code optimization across multiple files

## [0.15.0] - 2025-07-25

### **Added**
- **Tab-based configuration UI for iob-in node**
  - Reorganized configuration into 4 tabs: Data Source, Filtering, Output, Advanced
- **Configurable external triggering for iob-in nodes**
  - Enable/disable external triggering via checkbox (disabled by default for better performance)
  - Configurable trigger group names for organizing nodes by function/area
  - Function nodes can trigger cached state values using `flow.get('trigger_group_name')`

## [0.14.3] - 2025-07-16

### **Fixed**
- Prevent duplicate messages with delayed subscription consolidation

## [0.14.2] - 2025-07-16

### **Fixed**
- **iob-in**: Restore `subscribedStates` after connection recovery

## [0.14.1] - 2025-07-16

### **Fixed**
- Fix subscribe issue with multiple states
- Remove unnecessary `currentcount` messages

## [0.14.0] - 2025-07-15

### **Added**
- **Current value display in node status indicators**
  - iob-get: Shows last successfully retrieved value in status
  - iob-out: Shows last successfully set value in status
  - iob-in: Shows last received value in status (single state mode only)
  - 20-character truncation with "..." prefix for long values
  - JSON stringification for objects/arrays, explicit "null"/"undefined" display
  - Only displays values that passed all filters and were forwarded
  - Preserves error/connecting status text with higher priority
  - Falls back to "Ready" when no value has been processed yet
- **Value change filtering for iob-in node**
  - Three filter modes: send all events, send only value changes, send only value changes with baseline
  - Initial values always bypass change filtering to ensure reliable startup behavior
  - Enhanced status indicators showing active filter mode with [Changes] label
  - Deep object comparison with JSON.stringify and fallback for non-serializable objects
- **Advanced data format options for iobhistory node**
  - Remove Border Values option to exclude data points at start/end boundaries
  - Timestamp Format option: Unix milliseconds vs ISO 8601 string format
  - Data Format option: Full metadata vs Simple (ts/val only) for reduced payload
  - All options configurable via node settings and message property overrides

### **Changed**
- **Security: Credentials now properly encrypted** - Username and password are now stored as encrypted credentials in flows_cred.json instead of plain text in flows.json
  - **⚠️ BREAKING CHANGE**: Existing users must re-enter their username and password in server configuration nodes
- **Optimized multiple states subscription performance for iob-in**
  - Parallel subscription processing with concurrency limit
  - Optimized initial value loading with parallel batches for faster startup
  - Enhanced error handling with per-state retry logic
- **Improved grouped mode logic for iob-in**
  - Fallback timeout if some states are unavailable or do not exist
  - Cleaner handling of initial grouped messages
  - Better performance for large multiple state configurations

### **Fixed**
- **Event-based graceful OAuth token renewal** - Rewrite of authentication token refresh mechanism
  - Replaced full session rebuild with parallel connection strategy
  - Implemented subscribe-first overlap strategy to prevent missed events during token renewal
- **Improved timestamp formatting in iobhistory node**
  - Removed redundant "Local Time" format option - use "Custom Format" with "auto" timezone instead
  - Simplified custom timestamp formatting using native Intl.DateTimeFormat
  - Enhanced timezone handling with better internationalization support
- Enhance coordination between ConnectionManager, RecoveryManager and WebSocketManager during reconnections
- Improved error handling and recovery logic

## [0.13.0] - 2025-07-10

### **Changed**
- **Optimized getObjects with getObjectView** - Improved performance for object retrieval operations
- **Improved alias resolution performance in iobgetobject node**
  - Replaced individual getObject() calls with batch loading for alias targets
  - Added caching for already loaded objects to avoid redundant requests
  - Reduced API calls for large wildcard patterns with aliases
- **Optimized logging levels across all core managers**
  - Reduced INFO-level messages for cleaner production logs
  - Implemented operation logging with automatic importance detection
  - Moved technical details and internal state changes to DEBUG level
  - INFO level now focuses on admin-relevant events: connections, authentication, subscriptions, and important operations
  - DEBUG level provides comprehensive technical details for development and troubleshooting
- **Integrate ioBroker logging with Node-RED logging system**
- **Implement consistent cleanup/destroy pattern across all managers**
  - Standardized destroy() methods to call cleanup() first
  - Improved memory management and resource cleanup consistency

### **Fixed**
- **Shutdown timeout errors in log unsubscription**
  - Fixed race condition between log node cleanup and WebSocket manager destruction
  - Improved all unsubscribe methods with graceful degradation when clients are destroyed
  - Timeout errors during shutdown now logged as debug messages instead of errors

## [0.12.0] - 2025-07-07

### **Added**
- **Query management for iobhistory node**
  - Three query processing modes: parallel (default), sequential, drop
  - Sequential mode: queue multiple queries for ordered processing
  - Drop mode: discard new queries while one is running
  - Queue status display in node status indicator
  - Enhanced output with queryId, queryMode, and dropped properties
- **Alias resolution for iobgetobject node**
  - New "Include alias information" option for automatic alias resolution
  - Three resolution modes: both directions, target-only, reverse-only
  - aliasInfo property with isAlias, aliasTarget, and aliasedBy fields
  - Alias statistics for wildcard patterns showing relationship counts

### **Changed**
- **Simplified output format for iobgetobject node**
  - Removed redundant fields from output
  - Added conditional pattern field (only for wildcard queries)
  - Added conditional properties (appliedFilter, includesEnums, includesAliases)
  - Statistics now only included when data is available
- **iobhistory node UI improvements**
  - Reorganized configuration into tabbed interface: Data Source, Time Range, Processing, Output
  - Improved visual structure and user experience
  - Better grouping of related settings
- **Extracted Common Patterns**: Created comprehensive helper utilities to eliminate code duplication

## [0.11.0] - 2025-07-06

### **Added**
- **New node "iobsendto"** - Send commands to ioBroker adapters via sendTo functionality
  - Support for fire-and-forget and response modes
  - Configurable timeout for response operations
  - Dynamic instance, command, and message override via input messages

## [0.10.0] - 2025-07-06

### **Added**
- **Enum functionality for iobgetobject node**
  - New "Include assigned Enums" option for automatic enum assignment retrieval
  - Enum type filtering: all types, rooms only, functions only, or combinations
  - Enum data in output including room/function names, icons, and colors
  - Enum statistics showing coverage across retrieved objects

### **Changed**
- **Project structure reorganization**
  - Moved all node files (*.js, *.html) to `/nodes` directory for better organization
- **Node-RED palette organization**
  - Reorganized nodes into logical categories: "ioBroker WS" for all WebSocket-based nodes
- **Dependency management**
  - Downgraded Express from 5.x to 4.x (^4.19.0) for Node-RED compatibility
  - Fixed potential conflicts with Node-RED's internal Express usage

### **Fixed**
- **Race conditions in Multiple States subscriptions**
  - Implemented batch subscriptions replacing individual state subscriptions
  - Improved stability and performance for multiple states feature

## [0.9.5] - 2025-07-03

### **Added**
- **Multiple States mode for WS ioB in node**
  - New input mode supporting predefined lists of specific states
  - Grouped output format combining all current values in single message
  - Individual output mode for separate messages per state change

### **Changed**
- **Output message format for grouped mode**
  - New `grouped_states` topic for combined state messages
  - Added `changedState` and `changedValue` properties to track triggering state

### **Fixed**
- Fix auth manager reauthenticate bug
- Eliminate duplicate code and clean up utilities

## [0.9.4] - 2025-07-02

### **Fixed**
- **Dashboard 2.0 output format for iobhistory node**
  - Corrected data format to `[{x: timestamp, y: value}, ...]` for proper ui-chart compatibility

## [0.9.3] - 2025-07-02

### **Added**
- **Dashboard 2.0 output format for iobhistory node**
  - New "Dashboard 2.0 Format" option in output format dropdown
  - Direct compatibility with Node-RED Dashboard 2.0 ui-chart components
  - Timestamp-based data format: `[{series: [], data: [[timestamp, value], ...], labels: [""]}]`
  - Seamless integration for modern dashboard visualizations

## [0.9.2] - 2025-07-01

### **Added**
- **Architecture diagram** showing recommended Node-RED to ioBroker setup
- **Dedicated Admin instance recommendation** in documentation
- **Comprehensive node documentation** with individual files for each node

### **Changed**
- **Documentation structure** - extracted troubleshooting and use cases to separate files
- **Configuration section** - consolidated and simplified setup instructions
- **Node table** - added direct links to detailed documentation

## [0.9.1] - 2025-07-01

### **Fixed**
- **Race condition causing nodes to display "Waiting for Connection" status while functional**
  - Fixed timing issue between WebSocket connection establishment and node registration

## [0.9.0] - 2025-06-30

### **Added**
- **New node "iob-log"** - Live log subscription and monitoring
  - Real-time log message streaming from ioBroker with configurable log levels
  - Client-side log level filtering (silly, debug, info, warn, error)
  - Support for timestamp and source instance inclusion in output messages

## [0.8.1] - 2025-06-30

### **Fixed**
- **iobgetobject node crash when type filter excludes all objects**
  - Fixed "Cannot set properties of null" error that occurred when object type filtering resulted in no matches

## [0.8.0] - 2025-06-30

### **Added**
- **New node "iob-history"** - Historical data retrieval from ioBroker history adapters
  - History adapter auto-detection with real-time status indicators (🟢🟡🔴)
  - Support for History, SQL, and InfluxDB adapters
  - Multiple time range modes: Duration, Absolute, and Message-based
  - Advanced aggregation methods: none, onchange, average, min, max, minmax, total, count, percentile, quantile, integral
  - Multiple output formats: Array, Chart.js, and Statistics

## [0.7.0] - 2025-06-29

### **Added**
- **Object type filtering for iobgetobject node**
  - Wildcard pattern support for iobgetobject
  - Auto-detection of wildcard patterns

### **Fixed**
- Object type filter parameter passing

## [0.6.0] - 2025-06-28

### **Added**
- **New node "iob-inobject"** - Object subscription and monitoring
  - Real-time ioBroker object change monitoring
  - Wildcard pattern support for object subscriptions (e.g., system.adapter.*)
  - Object structure and configuration change detection
  - Object operation tracking (update/delete)

## [0.5.5] - 2025-06-27

### **Changed**
- Modularized WebSocket manager for better maintainability
- Improved reconnection handling
- Added German README (README.de.md)

## [0.5.4] - 2025-06-26

### **Fixed**
- Initial value and cache handling
- Enhanced connection cleanup to prevent zombie client instances
- Reconnection issues with auth mode

## [0.5.3] - 2025-06-25

### **Changed**
- Modularized WebSocket client and connection management
- Removed deprecated `iobout+` node

## [0.5.2] - 2025-06-24

### **Fixed**
- Refresh and clear buttons now only shown in tree mode

## [0.5.1] - 2025-06-24

### **Improved**
- TreeView: inline selection display and state-only validation

## [0.5.0] - 2025-06-24

### **Added**
- Enhanced `iob-out` node with auto-create functionality for non-existing states

## [0.4.4] - 2025-06-24

### **Fixed**
- Reconnection issues with improved retry logic and recovery callbacks
- Clear and Refresh button functionality in TreeView

## [0.4.3] - 2025-06-23

### **Fixed**
- Restored initial value function after refactoring

## [0.4.2] - 2025-06-22

### **Added**
- Centralized TreeView component with static resource serving

## [0.4.1] - 2025-06-22

### **Added**
- Wildcard pattern support for `iob-in` node

## [0.4.0] - 2025-06-22

### **Added**
- Initial value support for `iob-in` node
- Improved design consistency across all nodes

## [0.3.13] - 2025-06-22

### **Changed**
- SSL/TLS support for WebSocket and HTTP connections
- Proactive authentication token management
- CI/CD pipeline stabilization

## [0.3.9] - 2025-06-20

### **Fixed**
- Prevent adapter crash and retry loops on authentication mismatch

## [0.3.8] - 2025-06-20

### **Fixed**
- Enhanced reconnection handling
- npm publish workflow fixes

## [0.3.0] - 2025-06-16

### **Added**
- OAuth2 authentication support
- Usage examples

### **Fixed**
- Multiple connections per node

## [0.2.3] - 2025-06-16

### **Changed**
- Code cleanup and improved documentation

## [0.2.2] - 2025-06-16

### **Improved**
- Optimized TreeView performance
- Unified node naming and log format

## [0.2.0] - 2025-06-15

### **Added**
- `iob-getobject` node

### **Fixed**
- TreeView and reconnection issues

## [0.1.0] - 2025-06-14

### **Changed**
- **Complete rewrite: REST API → WebSocket** for all nodes
- TreeView introduced for all nodes
- Auto-select server config when only one instance exists
