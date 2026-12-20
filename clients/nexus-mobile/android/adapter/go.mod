module github.com/nexus-project/adapter-device-android

go 1.23

require (
	github.com/nexus-project/adapter-sdk-go v0.0.0
	github.com/nexus-project/internal/deviceadapter v0.0.0
)

replace github.com/nexus-project/adapter-sdk-go => ../../../../packages/adapters/nexus-adapter-sdks/nexus-adapter-sdk-go

replace github.com/nexus-project/internal/deviceadapter => ../../../internal/deviceadapter
