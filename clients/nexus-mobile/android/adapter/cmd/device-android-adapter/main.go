package main

import (
	"context"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
	"github.com/nexus-project/internal/deviceadapter"
)

const (
	adapterName    = "device-android-adapter"
	adapterVersion = "0.1.0"
	platformID     = "android"
)

var androidCaps = []string{
	"canvas",
	"camera",
	"screen",
	"sms",
	"voiceWake",
	"location",
}

var androidCommands = []string{
	"canvas.present",
	"canvas.hide",
	"canvas.navigate",
	"canvas.eval",
	"canvas.snapshot",
	"canvas.a2ui.push",
	"canvas.a2ui.pushJSONL",
	"canvas.a2ui.reset",
	"camera.snap",
	"camera.clip",
	"location.get",
	"screen.record",
	"sms.send",
}

var companion = deviceadapter.Device{
	Platform:            platformID,
	RequiresPermissions: true,
	Label:               "Android",
	Caps:                androidCaps,
	Commands:            androidCommands,
	Name:                adapterName,
	Version:             adapterVersion,
	Icon:                "android",
	SetupGuide:          "Install Nexus Android app, grant required permissions (camera/microphone/location/SMS as needed), then approve device pairing.",
}

func main() {
	nexadapter.Run(nexadapter.DefineAdapter(companion.Config()))
}

func info(ctx context.Context) (*nexadapter.AdapterInfo, error) {
	adapter := nexadapter.DefineAdapter(companion.Config())
	return adapter.Operations.AdapterInfo(ctx)
}
