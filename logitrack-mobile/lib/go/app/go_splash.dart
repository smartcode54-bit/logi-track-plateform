import 'package:flutter/material.dart';

/// The loading screen shown while the app starts and the session is being resolved: the animated LogiTrack logo
/// on the same dark navy as the edges of the GIF, so the frame blends into the screen.
class GoSplash extends StatelessWidget {
  const GoSplash({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFF050E1A),
      body: SizedBox.expand(
        child: Image.asset(
          'assets/images/splash.gif',
          width: double.infinity,
          fit: BoxFit.contain,
          gaplessPlayback: true,
        ),
      ),
    );
  }
}
