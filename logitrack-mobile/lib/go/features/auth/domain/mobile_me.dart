/// The signed-in driver as `GET /v1/mobile/me` answers it (T55).
class MobileMe {
  MobileMe({required this.userId, required this.email, required this.displayName, this.driver});

  final String userId;
  final String email;
  final String displayName;

  /// null for an account without a linked driver (it may not use the app: driver_profile_required).
  final MobileDriver? driver;

  factory MobileMe.fromJson(Map<String, dynamic> j) {
    final d = j['driver'];
    return MobileMe(
      userId: j['id'] as String? ?? '',
      email: j['email'] as String? ?? '',
      displayName: (j['displayName'] as String?)?.trim().isNotEmpty == true
          ? (j['displayName'] as String).trim()
          : (j['email'] as String? ?? ''),
      driver: d is Map<String, dynamic> ? MobileDriver.fromJson(d) : null,
    );
  }
}

class MobileDriver {
  MobileDriver({
    required this.id,
    required this.tenantId,
    required this.legacyDocId,
    this.licenseNumber,
    this.licenseType,
    this.licenseExpiredDate,
    this.hireDate,
    this.truckPlate,
    this.truckModel,
  });
  final String id;
  final String tenantId;
  final String legacyDocId;

  /// The profile fields below are optional: `GET /v1/mobile/me` serves them once the API adds them to `driver`
  /// (same names as the drivers read model: truckLicenseId, licenseType, licenseExpiredDate, hireDate,
  /// activeTruck / currentAssignment). Until then they are null and the profile shows a dash.
  final String? licenseNumber;
  final String? licenseType;
  final DateTime? licenseExpiredDate;
  final DateTime? hireDate;
  final String? truckPlate;
  final String? truckModel;

  factory MobileDriver.fromJson(Map<String, dynamic> j) {
    String? str(Object? v) => v is String && v.trim().isNotEmpty ? v.trim() : null;
    DateTime? date(Object? v) => v is String ? DateTime.tryParse(v) : null;
    final active = j['activeTruck'];
    final home = j['currentAssignment'];
    final truck = active is Map<String, dynamic> && str(active['truckPlate']) != null
        ? active
        : (home is Map<String, dynamic> ? home : null);
    return MobileDriver(
      id: j['id'] as String? ?? '',
      tenantId: j['tenantId'] as String? ?? '',
      legacyDocId: j['legacyDocId'] as String? ?? '',
      licenseNumber: str(j['truckLicenseId']) ?? str(j['licenseNumber']),
      licenseType: str(j['licenseType']),
      licenseExpiredDate: date(j['licenseExpiredDate']),
      hireDate: date(j['hireDate']),
      truckPlate: truck == null ? null : str(truck['truckPlate']),
      truckModel: truck == null ? null : str(truck['truckModel']),
    );
  }
}
