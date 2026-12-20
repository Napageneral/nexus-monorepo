package main

import (
	"context"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
	"github.com/nexus-project/internal/deviceadapter"
)

const (
	adapterName    = "device-macos-adapter"
	adapterVersion = "0.1.0"
	platformID     = "macos"
)

var macosCaps = []string{
	"canvas",
	"camera",
	"screen",
	"location",
}

var macosCommands = []string{
	"canvas.present",
	"canvas.hide",
	"canvas.navigate",
	"canvas.eval",
	"canvas.snapshot",
	"canvas.a2ui.push",
	"canvas.a2ui.pushJSONL",
	"canvas.a2ui.reset",
	"camera.list",
	"camera.snap",
	"camera.clip",
	"location.get",
	"screen.record",
	"system.notify",
	"system.which",
	"system.run",
}

var companion = deviceadapter.Device{
	Platform:            platformID,
	RequiresPermissions: true,
	Label:               "macOS",
	Caps:                macosCaps,
	Commands:            macosCommands,
	Name:                adapterName,
	Version:             adapterVersion,
	Icon:                "laptop",
	SetupGuide:          "Install Nexus macOS app, enable required system permissions (camera/screen/location/full disk where applicable), then approve device pairing.",
}

func main() {
	nexadapter.Run(nexadapter.DefineAdapter(companion.Config()))
}

func info(ctx context.Context) (*nexadapter.AdapterInfo, error) {
	adapter := nexadapter.DefineAdapter(companion.Config())
	return adapter.Operations.AdapterInfo(ctx)
}
