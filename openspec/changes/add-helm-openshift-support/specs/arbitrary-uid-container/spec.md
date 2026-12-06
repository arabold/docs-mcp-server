# Spec Delta

## Purpose

Ensures the production container runs safely with platform-assigned non-root identities and clearly defined mounted-storage permissions.

## ADDED Requirements

### Requirement: Arbitrary non-root execution
The production container SHALL start and provide its supported application behavior when run with an arbitrary non-zero user ID, without depending on that identity being present in the image's account database.

#### Scenario: Platform-assigned user
- **WHEN** the container runtime starts the image with an arbitrary non-zero user ID and group ID
- **THEN** the application starts and serves its configured interface

#### Scenario: Default Docker user
- **WHEN** no runtime user override is supplied
- **THEN** the image starts as the `node` user (uid 1000)

### Requirement: Writable runtime paths
The container SHALL keep application code non-writable while letting the default `node` user (uid 1000) and any uid in group 0 write the data and configuration folders.

#### Scenario: OpenShift-assigned user
- **WHEN** the container runs with an arbitrary non-zero uid and group 0
- **THEN** it can write `/data` and `/config` through their group-0 permissions

#### Scenario: Existing uid 1000 bind mounts
- **WHEN** a host folder prepared with `chown 1000:1000` is mounted at `/data`
- **THEN** the default user keeps write access to it

#### Scenario: Compatible mounted volumes
- **WHEN** writable volumes grant the runtime identity access to the data and configuration mount roots, for example through `fsGroup`
- **THEN** the application persists its database and configuration on those volumes

### Requirement: Rootless feature compatibility
Container features that are supported by the production image SHALL not require root privileges at runtime.

#### Scenario: Browser-backed processing
- **WHEN** the image runs with an arbitrary non-root identity and writable runtime storage
- **THEN** browser-backed document scraping can execute without privilege escalation

#### Scenario: Native document processing
- **WHEN** the image runs with an arbitrary non-root identity and processes a supported mounted document
- **THEN** native document extraction completes without root privileges
