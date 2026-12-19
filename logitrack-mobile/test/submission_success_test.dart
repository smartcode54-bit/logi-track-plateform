import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:logi_track_driver_app/core/presentation/widgets/submission_success.dart';

void main() {
  testWidgets('only the acknowledgement closes a submission receipt', (
    tester,
  ) async {
    var acknowledged = false;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: Builder(
            builder: (context) => FilledButton(
              onPressed: () async {
                await showSubmissionSuccess(
                  context: context,
                  title: 'Saved',
                  content: const Text('TRIP'),
                );
                acknowledged = true;
              },
              child: const Text('Save'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    await tester.tapAt(const Offset(5, 5));
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(acknowledged, isFalse);
    expect(find.text('TRIP'), findsOneWidget);
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();
    expect(acknowledged, isTrue);
    expect(find.text('TRIP'), findsNothing);
  });
}
