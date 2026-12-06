# ใส่เวอร์ชันเฟิร์มแวร์ลงตอน build (PlatformIO extra script, ทำงานก่อนคอมไพล์ทุกครั้ง)
#
#   เลขเวอร์ชัน   custom_fw_version ใน platformio.ini   (แก้ที่นั่นที่เดียว)
#   build        git commit สั้น + ".dirty" ถ้ามีไฟล์ใน src/ include/ platformio.ini ที่ยังไม่ commit
#
# ได้ macro:  FW_VERSION "0.1.0"   FW_BUILD "1f23dd1d"   FW_VERSION_FULL "0.1.0+1f23dd1d"
# (รูปแบบ semver: ส่วนหลัง + เป็น build metadata — ไม่มีผลกับการเทียบเวอร์ชัน)

import subprocess

Import("env")  # noqa: F821 — PlatformIO ใส่ให้ตอนรัน


def git(*args):
    try:
        return subprocess.check_output(
            ["git", "-C", env.subst("$PROJECT_DIR"), *args],  # noqa: F821
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
    except Exception:
        return ""


version = env.GetProjectOption("custom_fw_version", "0.0.0")  # noqa: F821
commit = git("rev-parse", "--short=8", "HEAD") or "nogit"
dirty = git("status", "--porcelain", "--", "src", "include", "scripts", "platformio.ini")
build = commit + (".dirty" if dirty else "")
full = f"{version}+{build}"

env.Append(  # noqa: F821
    CPPDEFINES=[
        ("FW_VERSION", env.StringifyMacro(version)),  # noqa: F821
        ("FW_BUILD", env.StringifyMacro(build)),  # noqa: F821
        ("FW_VERSION_FULL", env.StringifyMacro(full)),  # noqa: F821
    ]
)
print(f"Firmware version: {full}")
