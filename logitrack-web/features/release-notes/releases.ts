/**
 * The release history shown on `/app/release-notes`, newest first. Add a release at the top of `RELEASES` in the same
 * change that bumps `version` in logitrack-web/package.json (and the other package.json files that share it): the
 * first entry must carry that version, which releases.test.ts checks, so the sidebar's version line and this page
 * never disagree. Every line has a Thai and an English text; links point at `/app` pages by their menu label key, and
 * the page hides the ones the reader cannot open.
 */

export interface LocalizedText {
    th: string;
    en: string;
}

export interface ReleaseLink {
    /** An `/app` page; it must be in the route map (shared-docs/schemas/capabilities.ts). */
    href: string;
    /** The page's label key in the base dictionary, as its menu entry uses it. */
    labelKey: string;
}

export interface Release {
    /** Semantic version, without the `-web-n-mobile` style release label. */
    version: string;
    /** Release date, YYYY-MM-DD (Bangkok). */
    date: string;
    title: LocalizedText;
    items: readonly LocalizedText[];
    areas: LocalizedText;
    links: readonly ReleaseLink[];
}

export const RELEASES: readonly Release[] = [
    {
        version: "4.0.0",
        date: "2026-12-28",
        title: {
            th: "LogiTrack บน Go API และ PostgreSQL",
            en: "LogiTrack on the Go API and PostgreSQL",
        },
        items: [
            {
                th: "ทุกหน้าในเว็บอ่านและบันทึกข้อมูลผ่าน Go API กับ PostgreSQL ของเราเอง เว็บไม่โหลด Firebase อีกแล้ว ทั้งงานขนส่ง บัญชี เงินเดือน ลา แชท และประกาศ",
                en: "Every web page reads and saves through our own Go API and PostgreSQL, and the web no longer loads Firebase: operations, billing, payroll, leave, chat and broadcasts.",
            },
            {
                th: "หลายองค์กรในบัญชีเดียว: เพิ่มสมาชิกด้วยอีเมล แอดมินแยกตามองค์กร จำองค์กรเริ่มต้น และสลับองค์กรได้จากเมนู",
                en: "One account in several organisations: add members by email, an administrator per organisation, a remembered default organisation, and a switcher in the menu.",
            },
            {
                th: "หน้าตาใหม่ทั้งระบบ: เมนูเรียงตามลำดับงาน ค้นหาหน้าด้วย ⌘K / Ctrl+K ใช้บนมือถือได้ เปิดครั้งแรกเป็นภาษาไทย และทุกรายการแบ่งหน้าและเลือกจำนวนแถวได้",
                en: "A new look throughout: menus in the order of the work, ⌘K / Ctrl+K to jump to any page, phone layouts, Thai on a fresh browser, and every list paged with a rows-per-page picker.",
            },
            {
                th: "แผนที่ใช้ Google Maps และค้นหาสถานที่ได้ในตัวเลือกตำแหน่ง",
                en: "Maps run on Google Maps, with place search in the location picker.",
            },
            {
                th: "เครื่อง GPS ของเราเอง: ลงทะเบียนเครื่อง รับเส้นทางจากรถ และดูประวัติการเดินทางรายวัน จุด GPS เก็บรายจุดและบีบอัดหลัง 3 วัน",
                en: "Our own GPS trackers: register a device, receive its routes and view each day's route history. Fixes are kept one per row and compressed after 3 days.",
            },
            {
                th: "บัญชี: กำไรขาดทุนรายเที่ยว rate card ราคาฐานพร้อมขั้นน้ำมัน และแจ้งเที่ยวที่เส้นทางถูกแก้หลังคิดราคาแล้ว",
                en: "Billing: per-trip profit and loss, a base-price rate card with fuel band steps, and a flag on trips whose route was edited after pricing.",
            },
            {
                th: "ทีมดูแลระบบเข้าช่วยองค์กรได้เฉพาะเมื่อองค์กรเปิดสิทธิ์และยืนยันในหน้าตั้งค่าแล้ว",
                en: "Platform support can help inside an organisation only after that organisation turns access on and confirms it in its settings.",
            },
            {
                th: "แอปคนขับ 4.0 ต่อกับ Go API: เข้าสู่ระบบด้วย Google หน้าโปรไฟล์ เช็คอินรับงาน และยืนยันก่อนส่งงานตอนออฟไลน์",
                en: "Driver app 4.0 on the Go API: Google sign-in, a profile page, job check-in, and a confirmation before an offline submission.",
            },
        ],
        areas: {
            th: "ทั้งระบบ — เว็บ แอปคนขับ เครื่อง GPS และ API",
            en: "Everything — web, driver app, GPS trackers and API",
        },
        links: [
            { href: "/app/dashboard", labelKey: "nav.dashboard" },
            { href: "/app/job-assign", labelKey: "nav.jobAssign" },
            { href: "/app/gps-history", labelKey: "nav.gpsHistory" },
            { href: "/app/accounting/pnl", labelKey: "nav.pnl" },
            { href: "/app/security-center/users", labelKey: "securityCenter.userManagement" },
        ],
    },
];
