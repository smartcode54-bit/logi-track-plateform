import 'package:easy_localization/easy_localization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_bloc/flutter_bloc.dart';

import '../../../../core/theme/app_theme.dart';
import '../../../app/go_badge.dart';
import '../../../core/error_text.dart';
import '../data/google_identity_source.dart';
import 'login_bloc.dart';

/// The gotest login (spec mobile-go-core-loop R3, R7, R16, R17): email and password, or Google (developer-spec §11.4;
/// the button is disabled in a build without `GOOGLE_OIDC_CLIENT_ID`), against the Go API. "Forgot password" is not in
/// this slice.
class GoLoginPage extends StatefulWidget {
  const GoLoginPage({super.key, this.messageKey, required this.versionLabel});

  /// An i18n key to show above the form (session_expired_relogin, ...).
  final String? messageKey;
  final String versionLabel;

  @override
  State<GoLoginPage> createState() => _GoLoginPageState();
}

class _GoLoginPageState extends State<GoLoginPage> {
  final _form = GlobalKey<FormState>();
  final _email = TextEditingController();
  final _password = TextEditingController();
  bool _hidePassword = true;

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  void _submit(BuildContext context) {
    if (!(_form.currentState?.validate() ?? false)) return;
    context.read<LoginBloc>().add(LoginSubmitted(_email.text, _password.text));
  }

  @override
  Widget build(BuildContext context) {
    // The login is always dark (the Kinetic look), whatever theme the rest of the app uses.
    final theme = AppTheme.dark;
    final cs = theme.colorScheme;
    return Theme(
      data: theme,
      child: Scaffold(
        body: Container(
          decoration: const BoxDecoration(
            image: DecorationImage(
              image: AssetImage('assets/images/login_bg.png'),
              fit: BoxFit.cover,
            ),
          ),
          child: SafeArea(
            child: BlocBuilder<LoginBloc, LoginState>(
              builder: (context, state) {
                return Column(
                  children: [
                    Expanded(
                      child: Center(
                        child: SingleChildScrollView(
                          padding: const EdgeInsets.symmetric(
                            horizontal: 20,
                            vertical: 24,
                          ),
                          child: ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 400),
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.stretch,
                              children: [
                                _Brand(cs: cs),
                                const SizedBox(height: 32),
                                if (widget.messageKey != null)
                                  _Notice(text: widget.messageKey!.tr()),
                                if (state.error != null)
                                  _Notice(
                                    text: _errorText(state.error!),
                                    error: true,
                                  ),
                                Form(
                                  key: _form,
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: [
                                      _FieldLabel('email_label'.tr()),
                                      TextFormField(
                                        controller: _email,
                                        keyboardType:
                                            TextInputType.emailAddress,
                                        textInputAction: TextInputAction.next,
                                        autofillHints: const [
                                          AutofillHints.email,
                                        ],
                                        decoration: InputDecoration(
                                          hintText: 'email_hint'.tr(),
                                          prefixIcon: const Icon(
                                            Icons.person_outline,
                                            size: 20,
                                          ),
                                        ),
                                        validator: (v) =>
                                            (v ?? '').trim().isEmpty
                                            ? 'email_required'.tr()
                                            : null,
                                      ),
                                      const SizedBox(height: 16),
                                      _FieldLabel('password_label'.tr()),
                                      TextFormField(
                                        controller: _password,
                                        obscureText: _hidePassword,
                                        autofillHints: const [
                                          AutofillHints.password,
                                        ],
                                        decoration: InputDecoration(
                                          hintText: 'password_hint'.tr(),
                                          prefixIcon: const Icon(
                                            Icons.lock_outline,
                                            size: 20,
                                          ),
                                          suffixIcon: IconButton(
                                            icon: Icon(
                                              _hidePassword
                                                  ? Icons.visibility_outlined
                                                  : Icons
                                                        .visibility_off_outlined,
                                              size: 20,
                                            ),
                                            onPressed: () => setState(
                                              () => _hidePassword =
                                                  !_hidePassword,
                                            ),
                                          ),
                                        ),
                                        validator: (v) => (v ?? '').isEmpty
                                            ? 'password_required'.tr()
                                            : null,
                                        onFieldSubmitted: (_) =>
                                            _submit(context),
                                      ),
                                    ],
                                  ),
                                ),
                                const SizedBox(height: 24),
                                SizedBox(
                                  height: 48,
                                  child: FilledButton(
                                    style: FilledButton.styleFrom(
                                      backgroundColor: cs.primaryContainer,
                                      foregroundColor: cs.onPrimaryContainer,
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(12),
                                      ),
                                    ),
                                    onPressed: state.busy
                                        ? null
                                        : () => _submit(context),
                                    child: state.busy
                                        ? const SizedBox(
                                            height: 20,
                                            width: 20,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                            ),
                                          )
                                        : Row(
                                            mainAxisAlignment:
                                                MainAxisAlignment.center,
                                            children: [
                                              Text(
                                                'login'.tr(),
                                                style: const TextStyle(
                                                  fontSize: 16,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                              ),
                                              const SizedBox(width: 8),
                                              const Icon(Icons.login, size: 20),
                                            ],
                                          ),
                                  ),
                                ),
                                Padding(
                                  padding: const EdgeInsets.symmetric(
                                    vertical: 16,
                                  ),
                                  child: Row(
                                    children: [
                                      Expanded(
                                        child: Divider(
                                          color: cs.outlineVariant,
                                        ),
                                      ),
                                      Padding(
                                        padding: const EdgeInsets.symmetric(
                                          horizontal: 16,
                                        ),
                                        child: Text(
                                          'or'.tr(),
                                          style: TextStyle(
                                            color: cs.outline,
                                            fontSize: 12,
                                          ),
                                        ),
                                      ),
                                      Expanded(
                                        child: Divider(
                                          color: cs.outlineVariant,
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                                SizedBox(
                                  height: 48,
                                  child: OutlinedButton.icon(
                                    style: OutlinedButton.styleFrom(
                                      backgroundColor: const Color(0xFF2A2A2A),
                                      foregroundColor: cs.onSurface,
                                      side: const BorderSide(
                                        color: Color(0xFF4B5563),
                                      ),
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(12),
                                      ),
                                    ),
                                    onPressed:
                                        state.busy ||
                                            !context
                                                .read<LoginBloc>()
                                                .auth
                                                .googleAvailable
                                        ? null
                                        : () => context.read<LoginBloc>().add(
                                            GoogleLoginSubmitted(),
                                          ),
                                    icon: const Icon(
                                      Icons.g_mobiledata,
                                      size: 28,
                                    ),
                                    label: Text(
                                      'sign_in_google'.tr(),
                                      style: const TextStyle(
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
                    _Footer(versionLabel: widget.versionLabel),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

/// App icon tile, name + GO-TEST tag, and the welcome text.
class _Brand extends StatelessWidget {
  const _Brand({required this.cs});
  final ColorScheme cs;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        // The brand logo, a rounded square with a soft glow.
        Container(
          width: 120,
          height: 120,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(28),
            boxShadow: const [
              BoxShadow(
                color: Color(0x5500BFFF),
                blurRadius: 24,
                spreadRadius: 2,
              ),
            ],
          ),
          child: ClipRRect(
            borderRadius: BorderRadius.circular(28),
            child: Image.asset('assets/images/logo.jpg', fit: BoxFit.cover),
          ),
        ),
        const SizedBox(height: 16),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            Text(
              'LogiTrack - Pro',
              style: TextStyle(
                fontSize: 28,
                fontWeight: FontWeight.w800,
                color: cs.primary,
                letterSpacing: -0.5,
              ),
            ),
            const GoBadge(),
          ],
        ),
        const SizedBox(height: 12),
        Text(
          'welcome_back'.tr(),
          style: TextStyle(
            fontSize: 16,
            fontWeight: FontWeight.w600,
            color: cs.onSurface,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          'welcome_subtitle'.tr(),
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: 14, color: cs.onSurfaceVariant),
        ),
      ],
    );
  }
}

class _FieldLabel extends StatelessWidget {
  const _FieldLabel(this.text);
  final String text;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(left: 4, bottom: 6),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 12,
          fontWeight: FontWeight.w500,
          letterSpacing: 0.5,
          color: Theme.of(context).colorScheme.onSurfaceVariant,
        ),
      ),
    );
  }
}

/// EN / TH switch and the version label.
class _Footer extends StatelessWidget {
  const _Footer({required this.versionLabel});
  final String versionLabel;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final current = context.locale.languageCode;
    Widget chip(String code, String label) {
      final selected = current == code;
      return GestureDetector(
        onTap: () => context.setLocale(Locale(code)),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 4),
          decoration: BoxDecoration(
            color: selected ? cs.secondaryContainer : const Color(0xFF1E1E1E),
            borderRadius: BorderRadius.circular(12),
            border: selected ? null : Border.all(color: cs.outlineVariant),
          ),
          child: Text(
            label,
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w500,
              color: selected ? cs.onSecondaryContainer : cs.onSurfaceVariant,
            ),
          ),
        ),
      );
    }

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      color: Colors.black.withValues(alpha: 0.55),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              chip('en', 'EN'),
              const SizedBox(width: 8),
              chip('th', 'TH'),
            ],
          ),
          const SizedBox(height: 8),
          Text(versionLabel, style: TextStyle(fontSize: 12, color: cs.outline)),
        ],
      ),
    );
  }
}

/// The text of a login failure. `no_account` and `invalid_token` come only from `POST /v1/auth/google`: the password
/// login answers `invalid_credentials` for every wrong address or password.
String _errorText(Object error) {
  if (error is GoogleSignInFailed) {
    return 'login_error_google_failed'.tr(namedArgs: {'code': error.code});
  }
  return apiErrorText(
    error,
    overrides: const {
      'invalid_credentials': 'login_error_invalid_credentials',
      'account_disabled': 'login_error_account_disabled',
      'driver_profile_required': 'login_error_driver_profile_required',
      'no_account': 'login_error_google_no_account',
      'invalid_token': 'login_error_google_invalid_token',
    },
  );
}

class _Notice extends StatelessWidget {
  const _Notice({required this.text, this.error = false});
  final String text;
  final bool error;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Container(
      margin: const EdgeInsets.only(bottom: 16),
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: error ? cs.errorContainer : cs.secondaryContainer,
        borderRadius: BorderRadius.circular(8),
      ),
      child: Text(
        text,
        style: TextStyle(
          color: error ? cs.onErrorContainer : cs.onSecondaryContainer,
        ),
      ),
    );
  }
}
