"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Plus, Satellite } from "lucide-react";

import { useLanguage } from "@/context/language";
import { PagePermissionGuard } from "@/components/page-permission-guard";
import { CAPABILITIES } from "@/lib/capabilities";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { taskService, type TaskTruck } from "@/features/tasks/services/taskService";
import {
    rotateGpsDeviceKey,
    subscribeGpsDevices,
    updateGpsDevice,
    type IssuedKey,
} from "@/features/gps-devices/api/gpsDevices";
import { GpsDeviceTable } from "@/features/gps-devices/components/GpsDeviceTable";
import { RegisterGpsDeviceDialog } from "@/features/gps-devices/components/RegisterGpsDeviceDialog";
import { DeviceKeyRevealDialog } from "@/features/gps-devices/components/DeviceKeyRevealDialog";
import type { GpsDevice } from "@/validate/gpsDeviceSchema";
import { bangkokDateStr } from "@/lib/gpsHistory";

function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

function GpsDevicesContent() {
    const { t } = useLanguage();
    const router = useRouter();
    const [devices, setDevices] = useState<GpsDevice[]>([]);
    const [trucks, setTrucks] = useState<TaskTruck[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    // Re-render the stale badges every 30 s without a reload.
    const [now, setNow] = useState(() => Date.now());

    const [dialogOpen, setDialogOpen] = useState(false);
    const [editing, setEditing] = useState<GpsDevice | null>(null);
    const [issued, setIssued] = useState<IssuedKey | null>(null);
    const [rotateTarget, setRotateTarget] = useState<GpsDevice | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        const unsub = subscribeGpsDevices(
            (list) => {
                setDevices(list);
                setLoading(false);
            },
            (e) => {
                console.error("[GpsDevices]", e);
                setError(e.message);
                setLoading(false);
            },
        );
        return () => unsub();
    }, []);

    useEffect(() => {
        taskService
            .fetchTrucks()
            .then((list) => setTrucks(list.sort((a, b) => (a.licensePlate ?? "").localeCompare(b.licensePlate ?? ""))))
            .catch((e) => console.error("[GpsDevices] trucks", e));
    }, []);

    useEffect(() => {
        const id = window.setInterval(() => setNow(Date.now()), 30_000);
        return () => window.clearInterval(id);
    }, []);

    const openRegister = () => {
        setEditing(null);
        setDialogOpen(true);
    };

    const openEdit = (device: GpsDevice) => {
        setEditing(device);
        setDialogOpen(true);
    };

    const toggleStatus = async (device: GpsDevice) => {
        const next = device.status === "active" ? "disabled" : "active";
        try {
            await updateGpsDevice({ imei: device.imei, status: next });
            toast.success(t(next === "disabled" ? "gpsDevices.toast.disabled" : "gpsDevices.toast.enabled"));
        } catch (e) {
            toast.error(t("gpsDevices.toast.failed", { message: errorMessage(e) }));
        }
    };

    const confirmRotate = async () => {
        if (!rotateTarget) return;
        setBusy(true);
        try {
            const result = await rotateGpsDeviceKey(rotateTarget.imei);
            setRotateTarget(null);
            setIssued(result);
        } catch (e) {
            toast.error(t("gpsDevices.toast.failed", { message: errorMessage(e) }));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="space-y-6 p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                    <h1 className="flex items-center gap-2 text-3xl font-bold tracking-tight">
                        <Satellite className="h-7 w-7" />
                        {t("gpsDevices.title")}
                    </h1>
                    <p className="mt-2 text-muted-foreground">{t("gpsDevices.subtitle")}</p>
                </div>
                <Button onClick={openRegister}>
                    <Plus className="mr-2 h-4 w-4" />
                    {t("gpsDevices.register")}
                </Button>
            </div>

            <Card>
                <CardHeader>
                    <CardTitle>{t("gpsDevices.listTitle")}</CardTitle>
                    <CardDescription>{t("gpsDevices.listHint")}</CardDescription>
                </CardHeader>
                <CardContent>
                    {loading ? (
                        <div className="flex justify-center py-10">
                            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
                        </div>
                    ) : error ? (
                        <Alert variant="destructive">
                            <AlertDescription>{t("gpsDevices.loadFailed", { message: error })}</AlertDescription>
                        </Alert>
                    ) : devices.length === 0 ? (
                        <p className="py-6 text-sm text-muted-foreground">{t("gpsDevices.empty")}</p>
                    ) : (
                        <GpsDeviceTable
                            devices={devices}
                            now={now}
                            onEdit={openEdit}
                            onRotateKey={setRotateTarget}
                            onToggleStatus={toggleStatus}
                            onViewHistory={(d) =>
                                d.truckId &&
                                router.push(
                                    `/app/gps-history?truck=${encodeURIComponent(d.truckId)}&date=${bangkokDateStr(Date.now())}`,
                                )
                            }
                        />
                    )}
                </CardContent>
            </Card>

            <RegisterGpsDeviceDialog
                open={dialogOpen}
                onOpenChange={setDialogOpen}
                trucks={trucks}
                device={editing}
                onKeyIssued={setIssued}
            />

            <DeviceKeyRevealDialog issued={issued} onClose={() => setIssued(null)} />

            <Dialog open={rotateTarget !== null} onOpenChange={(open) => !open && !busy && setRotateTarget(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{t("gpsDevices.rotate.title")}</DialogTitle>
                        <DialogDescription>
                            {t("gpsDevices.rotate.description", { device: rotateTarget?.label || rotateTarget?.imei || "" })}
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setRotateTarget(null)} disabled={busy}>
                            {t("gpsDevices.rotate.cancel")}
                        </Button>
                        <Button variant="destructive" onClick={confirmRotate} disabled={busy}>
                            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                            {t("gpsDevices.rotate.confirm")}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}

export default function GpsDevicesPage() {
    return (
        <PagePermissionGuard capability={CAPABILITIES.security_manage_gps_devices}>
            <GpsDevicesContent />
        </PagePermissionGuard>
    );
}
