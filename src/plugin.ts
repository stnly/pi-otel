// The maker of the plugin's names: each is `<name>.<short>`. A module of its own that imports nothing of the plugin's.

import { plugin } from "@earendil-works/pi-roam/v1";

export const otelPlugin = plugin("pi-otel");
