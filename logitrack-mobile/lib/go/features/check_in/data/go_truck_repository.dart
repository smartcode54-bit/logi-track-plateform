import '../../../../core/api/api_client.dart';
import '../../../../features/home/data/repositories/trucks_repository.dart' show SelectableTruck;

/// The driver's company trucks for the check-in picker (`GET /v1/mobile/trucks`, spec mobile-go-core-loop R12, R20):
/// only active trucks with a vehicle class come back, so every one offered can price the trip.
class GoTruckRepository {
  GoTruckRepository(this.api);
  final ApiClient api;

  Future<List<SelectableTruck>> companyTrucks() async {
    final out = <SelectableTruck>[];
    String? cursor;
    do {
      final page = await api.getPage('/v1/mobile/trucks', query: {'cursor': ?cursor});
      for (final t in page.items) {
        out.add(SelectableTruck(
          id: t['id'] as String? ?? '',
          licensePlate: (t['licensePlate'] as String? ?? '').trim(),
          docType: (t['typeRaw'] as String? ?? '').trim(),
          model: t['model'] as String?,
        ));
      }
      cursor = page.nextCursor;
    } while (cursor != null && out.length < 1000);
    return out;
  }

  /// Active peer drivers in the caller's tenant (`GET /v1/mobile/drivers`) for the optional helper picker.
  Future<List<Map<String, String>>> companyDrivers() async {
    final page = await api.getPage('/v1/mobile/drivers');
    final out = <Map<String, String>>[];
    for (final item in page.items) {
      final id = (item['id'] as String? ?? '').trim();
      if (id.isEmpty) continue;
      final name = '${item['firstName'] ?? ''} ${item['lastName'] ?? ''}'.trim();
      final display = name.isNotEmpty
          ? name
          : ((item['fullNameTh'] as String?) ?? (item['name'] as String?) ?? id).trim();
      out.add({'id': id, 'name': display});
    }
    out.sort((a, b) => (a['name'] ?? '').compareTo(b['name'] ?? ''));
    return out;
  }
}
