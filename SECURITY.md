# Security

## Reporting a vulnerability
Use GitHub's private reporting: go to the **Security** tab of this repository and choose **Report a vulnerability**. Please don't open a public issue.

I'll reply as soon as I can, and I'll tell you when it's fixed.

## What's in scope
- Anything that lets text from a file, a network source or a program fake an approval, open a Kiro pane, or run something the user didn't approve.
- Ways around the approval cards, the file-open allowlist, or the escaping of Kiro's replies.
- Leaks of the per-tab open-Kiro token.

## Known limitation
In Command Prompt tabs on Windows, the per-tab token stays in the tab's environment, so programs started there can read it. This is documented in the README under Safety and is accepted.

## Supported versions
Only the latest release gets fixes.
