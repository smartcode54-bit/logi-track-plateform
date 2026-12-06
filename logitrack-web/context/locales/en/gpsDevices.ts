export default {
    // Page — Security Center → GPS devices (ADR 0033)
    "gpsDevices.subtitle": "Our in-truck GPS trackers: which truck each one is in, when it last reported, and its keys.",
    "gpsDevices.register": "Register device",
    "gpsDevices.listTitle": "Devices",
    "gpsDevices.listHint": "A moving truck reports every 30 seconds, a parked one every 5 minutes. Stale = nothing for 10 minutes.",
    "gpsDevices.loadFailed": "Could not load devices: {message}",
    "gpsDevices.empty": "No GPS device registered yet.",

    // Table
    "gpsDevices.table.device": "Device",
    "gpsDevices.table.truck": "Truck",
    "gpsDevices.table.lastSeen": "Last report",
    "gpsDevices.table.fw": "Firmware",
    "gpsDevices.table.power": "Power",
    "gpsDevices.table.signal": "Signal",
    "gpsDevices.table.backlog": "Unsent batches",
    "gpsDevices.table.status": "Status",
    "gpsDevices.table.actions": "Actions",

    "gpsDevices.badge.noTruck": "No truck",
    "gpsDevices.badge.never": "Never",
    "gpsDevices.badge.stale": "Stale",
    "gpsDevices.badge.active": "Active",
    "gpsDevices.badge.disabled": "Disabled",
    "gpsDevices.mode.moving": "Moving",
    "gpsDevices.mode.parked": "Parked",
    "gpsDevices.power.min": "min {value} V",
    "gpsDevices.signal.gps": "GPS {grade}",
    "gpsDevices.signal.net": "4G {grade}",
    "gpsDevices.backlog.dropped": "{count} dropped (queue full)",

    "gpsDevices.actions.viewHistory": "View route history",
    "gpsDevices.actions.edit": "Edit / change truck",
    "gpsDevices.actions.rotateKey": "Issue new key",
    "gpsDevices.actions.disable": "Disable",
    "gpsDevices.actions.enable": "Enable",

    // Register / edit dialog
    "gpsDevices.dialog.registerTitle": "Register GPS device",
    "gpsDevices.dialog.editTitle": "Edit GPS device",
    "gpsDevices.dialog.description": "The IMEI is shown on the device's WiFi page and on the modem label.",
    "gpsDevices.dialog.imei": "IMEI",
    "gpsDevices.dialog.imeiHint": "15 digits",
    "gpsDevices.dialog.label": "Name",
    "gpsDevices.dialog.labelPlaceholder": "e.g. Tracker 01",
    "gpsDevices.dialog.truck": "Truck",
    "gpsDevices.dialog.truckPlaceholder": "Search a plate",
    "gpsDevices.dialog.unbindTruck": "Remove from truck",
    "gpsDevices.dialog.noTruckHint": "Not in a truck yet — its route is stored but it does not show on the map.",
    "gpsDevices.dialog.cancel": "Cancel",
    "gpsDevices.dialog.save": "Save",
    "gpsDevices.dialog.register": "Register and issue key",

    "gpsDevices.validation.imei": "Enter a valid 15-digit IMEI",
    "gpsDevices.validation.labelTooLong": "Name is too long (max 60 characters)",

    // Key shown once
    "gpsDevices.key.title": "Device key",
    "gpsDevices.key.description": "Key for device {imei}.",
    "gpsDevices.key.warning": "This key is shown only once. Copy it now — after you close this, the only way to get a key is to issue a new one.",
    "gpsDevices.key.setupHint": "Connect to the device's WiFi, open its page → Settings, paste the key and save.",
    "gpsDevices.key.copy": "Copy key",
    "gpsDevices.key.copied": "Key copied",
    "gpsDevices.key.copyFailed": "Could not copy — select the key and copy it by hand",
    "gpsDevices.key.done": "I have saved the key",

    // Rotate confirm
    "gpsDevices.rotate.title": "Issue a new key?",
    "gpsDevices.rotate.description": "The current key of {device} stops working immediately. The device keeps its unsent data and resumes once the new key is entered on it.",
    "gpsDevices.rotate.cancel": "Cancel",
    "gpsDevices.rotate.confirm": "Issue new key",

    // Toasts
    "gpsDevices.toast.registered": "Device registered",
    "gpsDevices.toast.updated": "Device updated",
    "gpsDevices.toast.disabled": "Device disabled — its uploads are now refused",
    "gpsDevices.toast.enabled": "Device enabled",
    "gpsDevices.toast.failed": "Failed: {message}",
};
