import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:logi_track_driver_app/components/check_in_widgets.dart';
import 'package:logi_track_driver_app/components/truck_picker_field.dart';
import 'package:logi_track_driver_app/core/theme/app_theme.dart';
import 'package:logi_track_driver_app/features/home/data/repositories/trucks_repository.dart'
    show SelectableTruck;

// 1x1 transparent PNG bytes for testing filled photo slots.
final _samplePng = Uint8List.fromList(<int>[
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
  0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
  0x42, 0x60, 0x82,
]);

Widget _wrap(Widget child) => MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(body: SingleChildScrollView(child: child)),
    );

void main() {
  testWidgets('CheckInTripSummaryCard renders task ID, source, badge, and details', (tester) async {
    await tester.pumpWidget(
      _wrap(
        const CheckInTripSummaryCard(
          taskDisplayId: 'FM-2025-001',
          sourceName: 'Bangkok Hub',
          statusLabel: 'ACTIVE',
          details: [
            CheckInSummaryDetail(
              icon: Icons.flag_outlined,
              label: 'Destination',
              value: 'Chiang Mai SOC',
            ),
          ],
        ),
      ),
    );

    expect(find.text('FM-2025-001'), findsOneWidget);
    expect(find.textContaining('Bangkok Hub'), findsOneWidget);
    expect(find.text('ACTIVE'), findsOneWidget);
    expect(find.textContaining('Chiang Mai SOC'), findsOneWidget);
  });

  testWidgets('CheckInPhotosSection shows 2 slots, GPS coords, and filled checkmarks', (tester) async {
    var entranceTapped = false;
    var appTapped = false;

    await tester.pumpWidget(
      _wrap(
        CheckInPhotosSection(
          entranceSlot: CheckInPhotoSlotData(
            icon: Icons.add_a_photo_outlined,
            title: 'Source Entrance',
            subtitle: 'Capture facility entrance or gate.',
            bytes: null,
            onTap: () => entranceTapped = true,
          ),
          customerAppSlot: CheckInPhotoSlotData(
            icon: Icons.inventory_2_outlined,
            title: 'Customer App Task',
            subtitle: 'Photo of task details in the customer app.',
            bytes: _samplePng,
            onTap: () => appTapped = true,
          ),
          latitude: 13.7563,
          longitude: 100.5018,
        ),
      ),
    );

    expect(find.text('Source Entrance'), findsOneWidget);
    expect(find.text('Customer App Task'), findsOneWidget);
    expect(find.text('13.7563° N, 100.5018° E'), findsOneWidget);
    expect(find.byIcon(Icons.check_circle), findsOneWidget);

    await tester.tap(find.text('Source Entrance'));
    await tester.tap(find.text('Customer App Task'));
    expect(entranceTapped, isTrue);
    expect(appTapped, isTrue);
  });

  testWidgets('CheckInArrivalConfirmationCard toggles and CheckInConfirmButton respects enabled', (tester) async {
    var checked = false;
    var submitted = false;

    await tester.pumpWidget(
      _wrap(
        StatefulBuilder(
          builder: (context, setState) => Column(
            children: [
              CheckInArrivalConfirmationCard(
                value: checked,
                onChanged: (v) => setState(() => checked = v),
              ),
              CheckInConfirmButton(
                enabled: checked,
                submitting: false,
                onPressed: () => submitted = true,
              ),
            ],
          ),
        ),
      ),
    );

    // Disabled initially
    await tester.tap(find.byType(ElevatedButton));
    expect(submitted, isFalse);

    // Toggle checkbox
    await tester.tap(find.byType(Checkbox));
    await tester.pump();
    expect(checked, isTrue);

    // Enabled now
    await tester.tap(find.byType(ElevatedButton));
    expect(submitted, isTrue);
  });

  testWidgets('TruckPickerField searches and selects inline at component position', (tester) async {
    const trucks = [
      SelectableTruck(id: 't1', licensePlate: '70-1234', docType: '4W', model: 'Isuzu'),
      SelectableTruck(id: 't2', licensePlate: '71-5678', docType: '6W', model: 'Hino'),
    ];
    SelectableTruck? picked;

    await tester.pumpWidget(
      _wrap(
        Padding(
          padding: const EdgeInsets.all(16),
          child: StatefulBuilder(
            builder: (context, setState) => TruckPickerField(
              trucks: trucks,
              selected: picked,
              onChanged: (t) => setState(() => picked = t),
            ),
          ),
        ),
      ),
    );

    // Tap field to open inline anchored dropdown (no bottom sheet, no autofocus keyboard).
    await tester.tap(find.byType(InputDecorator));
    await tester.pumpAndSettle();
    expect(find.text('70-1234'), findsOneWidget);
    expect(find.text('71-5678'), findsOneWidget);

    // Search TextField inside dropdown is NOT focused until the user explicitly taps it.
    final searchField = tester.widget<TextField>(find.byType(TextField));
    expect(searchField.autofocus, isFalse);
    expect(searchField.focusNode?.hasFocus, isFalse);

    // Filter inline only when the user taps and types into the search box.
    await tester.enterText(find.byType(TextField), '5678');
    await tester.pumpAndSettle();
    expect(find.text('70-1234'), findsNothing);
    expect(find.text('71-5678'), findsOneWidget);

    // Select filtered item.
    await tester.tap(find.text('71-5678'));
    await tester.pumpAndSettle();
    expect(picked?.id, 't2');
  });

  testWidgets('showCheckInValidationModal displays all missing items and dismisses on OK', (tester) async {
    await tester.pumpWidget(
      _wrap(
        Builder(
          builder: (context) => ElevatedButton(
            onPressed: () => showCheckInValidationModal(
              context: context,
              messages: const ['Missing photo 1', 'Missing photo 2'],
            ),
            child: const Text('Trigger'),
          ),
        ),
      ),
    );

    await tester.tap(find.text('Trigger'));
    await tester.pumpAndSettle();

    expect(find.byType(AlertDialog), findsOneWidget);
    expect(find.text('Missing photo 1'), findsOneWidget);
    expect(find.text('Missing photo 2'), findsOneWidget);

    await tester.tap(find.byType(FilledButton));
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
  });
}
