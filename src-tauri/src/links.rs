//! Opens web links in the user's default browser.
//!
//! Only plain http(s) URLs are accepted, so text from Kiro or a shell can't launch files,
//! `file://` paths or other protocol handlers.

fn checked_url(url: &str) -> Result<&str, String> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://"));
    let valid = matches!(rest, Some(r) if !r.is_empty())
        && url.len() <= 4096
        && !url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"');
    if valid {
        return Ok(url);
    }
    // Echo only the start of a rejected value: it came from the page and can be long.
    let shown: String = url.chars().take(200).collect();
    let more = if url.chars().count() > 200 { "..." } else { "" };
    Err(format!("Not a web link: {shown}{more}"))
}

#[tauri::command(async)]
pub fn open_url(url: String) -> Result<(), String> {
    let url = checked_url(&url)?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // url.dll hands the link to the default browser without going through cmd's parsing.
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("Couldn't open the browser: {e}"))
    }
    #[cfg(not(windows))]
    {
        let _ = url;
        Err("Opening links is only supported on Windows for now".into())
    }
}

#[cfg(test)]
mod tests {
    use super::checked_url;

    #[test]
    fn only_web_links() {
        assert!(checked_url("https://kiro.dev/docs?a=1&b=2").is_ok());
        assert!(checked_url("HTTP://example.com").is_ok());
        for bad in ["file:///C:/Windows/System32/calc.exe", "https://", "javascript:alert(1)", "C:\\x.exe", "https://a.com/\" x", "https://a.com/ b"] {
            assert!(checked_url(bad).is_err(), "{bad}");
        }
        let long = format!("x{}", "y".repeat(5000));
        assert!(checked_url(&long).unwrap_err().len() < 250);
    }
}
