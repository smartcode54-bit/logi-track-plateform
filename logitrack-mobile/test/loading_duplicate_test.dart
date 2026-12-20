import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:logi_track_driver_app/features/home/data/repositories/trip_records_repository.dart';

typedef _Data = Map<String, dynamic>;

class _Metadata extends Fake implements SnapshotMetadata {
  _Metadata({this.hasPendingWrites = false, this.isFromCache = false});
  @override
  final bool hasPendingWrites;
  @override
  final bool isFromCache;
}

// FlutterFire seals this API. Only the test double implements it here.
// ignore: subtype_of_sealed_class
class _Doc extends Fake implements QueryDocumentSnapshot<_Data> {
  _Doc(this.id, this.metadata, {this.exists = true});
  @override
  final String id;
  @override
  final SnapshotMetadata metadata;
  @override
  final bool exists;
  @override
  _Data data() => {};
}

// FlutterFire seals this API. Only the test double implements it here.
// ignore: subtype_of_sealed_class
class _Ref extends Fake implements DocumentReference<_Data> {
  _Ref(this.doc, this.error);
  final _Doc doc;
  final String? error;
  @override
  Future<DocumentSnapshot<_Data>> get([GetOptions? options]) async {
    expect(options?.source, Source.server);
    if (error != null) {
      throw FirebaseException(plugin: 'cloud_firestore', code: error!);
    }
    return doc;
  }
}

class _Seals extends Fake implements QuerySnapshot<_Data> {
  _Seals(this.metadata, this.docs);
  @override
  final SnapshotMetadata metadata;
  @override
  final List<QueryDocumentSnapshot<_Data>> docs;
}

// FlutterFire seals this API. Only the test double implements it here.
// ignore: subtype_of_sealed_class
class _Trips extends Fake implements CollectionReference<_Data> {
  _Trips({
    this.error,
    this.tripPending = false,
    this.cached = false,
    this.sealPending = false,
    this.exists = false,
  });
  final String? error;
  final bool tripPending, cached, sealPending, exists;

  @override
  DocumentReference<_Data> doc([String? path]) => _Ref(
    _Doc(
      path!,
      _Metadata(hasPendingWrites: tripPending, isFromCache: cached),
      exists: exists,
    ),
    error,
  );

  @override
  dynamic noSuchMethod(Invocation invocation) {
    if (invocation.memberName == #where) {
      expect(invocation.positionalArguments.single, 'sealCode');
      expect(invocation.namedArguments[#isEqualTo], 'SEAL');
      return this;
    }
    return super.noSuchMethod(invocation);
  }

  @override
  Query<_Data> limit(int limit) => this;

  @override
  Future<QuerySnapshot<_Data>> get([GetOptions? options]) async {
    expect(options?.source, Source.server);
    final metadata = _Metadata(hasPendingWrites: sealPending);
    return _Seals(metadata, [_Doc('OTHER', metadata)]);
  }
}

void main() {
  Future<DuplicateCheckResult> check(_Trips trips, {String? seal}) =>
      checkDuplicateTripIdAndSeal(tripId: 'TRIP', sealCode: seal, trips: trips);

  test('uses server reads and respects a committed trip and seal', () async {
    expect((await check(_Trips())).hasDuplicate, isFalse);
    final result = await check(_Trips(exists: true), seal: ' SEAL ');
    expect(result.tripIdExists, isTrue);
    expect(result.sealCodeExists, isTrue);
  });
  test(
    'a pending trip or seal must wait and is not a confirmed duplicate',
    () async {
      await expectLater(
        check(_Trips(tripPending: true, exists: true)),
        throwsA(DuplicateCheckFailure.pending),
      );
      await expectLater(
        check(_Trips(sealPending: true), seal: 'SEAL'),
        throwsA(DuplicateCheckFailure.pending),
      );
    },
  );
  test('cached answers and connectivity errors prevent submission', () async {
    for (final trips in [
      _Trips(cached: true),
      _Trips(error: 'unavailable'),
      _Trips(error: 'deadline-exceeded'),
    ]) {
      await expectLater(check(trips), throwsA(DuplicateCheckFailure.offline));
    }
  });
  test('a scanned value must be a single trip document ID', () async {
    for (final id in [' ', 'a/b', 'a/b/c']) {
      await expectLater(
        checkDuplicateTripIdAndSeal(tripId: id, trips: _Trips()),
        throwsA(DuplicateCheckFailure.failed),
      );
    }
  });
  test('permission errors have their own message', () async {
    await expectLater(
      check(_Trips(error: 'permission-denied')),
      throwsA(DuplicateCheckFailure.failed),
    );
  });
}
