package main

import (
	"context"

	nexadapter "github.com/nexus-project/adapter-sdk-go"
	"github.com/nexus-project/internal/deviceadapter"
)

const (
	adapterName    = "device-ios-adapter"
	adapterVersion = "0.1.0"
	platformID     = "ios"
)

var iosCaps = []string{
	"canvas",
	"camera",
	"screen",
	"voiceWake",
	"location",
	"device",
	"photos",
	"contacts",
	"calendar",
	"reminders",
	"motion",
}

var iosCommands = []string{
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
	"chat.push",
	"talk.ptt.start",
	"talk.ptt.stop",
	"talk.ptt.cancel",
	"talk.ptt.once",
	"device.status",
	"device.info",
	"photos.latest",
	"contacts.search",
	"contacts.add",
	"calendar.events",
	"calendar.add",
	"reminders.list",
	"reminders.add",
	"motion.activity",
	"motion.pedometer",
}

var companion = deviceadapter.Device{
	Platform:            platformID,
	RequiresPermissions: false,
	Label:               "iOS",
	Caps:                iosCaps,
	Commands:            iosCommands,
	Name:                adapterName,
	Version:             adapterVersion,
	Icon:                "phone",
	SetupGuide:          "Install Nexus iOS app, connect it to your runtime, then approve pairing via device.pair.* before invoking commands.",
}

func main() {
	nexadapter.Run(nexadapter.DefineAdapter(companion.Config()))
}

func info(ctx context.Context) (*nexadapter.AdapterInfo, error) {
	adapter := nexadapter.DefineAdapter(companion.Config())
	return adapter.Operations.AdapterInfo(ctx)
}
