"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __exportStar = (this && this.__exportStar) || function(m, exports) {
    for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(exports, p)) __createBinding(exports, m, p);
};
Object.defineProperty(exports, "__esModule", { value: true });
const admin = __importStar(require("firebase-admin"));
const options_1 = require("firebase-functions/v2/options");
// Initialize Firebase Admin
admin.initializeApp();
// Set global options for all functions
(0, options_1.setGlobalOptions)({
    region: "asia-southeast1", // Singapore region (closest to Thailand)
    maxInstances: 10,
    enforceAppCheck: true, // Reject requests without a valid App Check token
});
// Export functions from separate files
__exportStar(require("./auth"), exports);
__exportStar(require("./authSessions"), exports);
__exportStar(require("./users"), exports);
__exportStar(require("./triggers"), exports);
__exportStar(require("./distances"), exports);
__exportStar(require("./chat"), exports);
__exportStar(require("./cartrack"), exports);
__exportStar(require("./holidays"), exports);
__exportStar(require("./securityEvents"), exports);
__exportStar(require("./bangchakOilPrice"), exports);
__exportStar(require("./monthlyFuelPriceSnapshot"), exports);
__exportStar(require("./syncBangchakFuelMonthlySnapshot"), exports);
__exportStar(require("./tripBillingOnDelivered"), exports);
__exportStar(require("./backfillCustomerLinks"), exports);
__exportStar(require("./backfillTripJobCategory"), exports);
__exportStar(require("./renameTripRecord"), exports);
__exportStar(require("./billingRoundMigration"), exports);
__exportStar(require("./tasks"), exports);
__exportStar(require("./multiDeliveryTrips"), exports);
__exportStar(require("./standbyBilling"), exports);
__exportStar(require("./backfillTripTruckData"), exports);
__exportStar(require("./backfillTruckType"), exports);
__exportStar(require("./backfillDriverAuthHistory"), exports);
__exportStar(require("./driverCompensation"), exports);
__exportStar(require("./lineNotify"), exports);
__exportStar(require("./tripEvidence"), exports);
__exportStar(require("./gpsIngest"), exports);
__exportStar(require("./gpsDevices"), exports);
//# sourceMappingURL=index.js.map