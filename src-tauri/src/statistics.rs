use std::path::PathBuf;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, Transaction};
use serde::{Deserialize, Serialize};

const HISTORY_MIGRATION_KEY: &str = "history-v1";
const SUBTITLE_EXCLUSION_MIGRATION_KEY: &str = "subtitle-exclusion-v1";
const SUBTITLE_FILE_EXTENSIONS: &[&str] = &[
    "ass", "lrc", "srt", "ssa", "srv1", "srv2", "srv3", "ttml", "vtt",
];

#[derive(Debug, Serialize)]
pub struct DomainStatistics {
    pub domain: String,
    pub file_count: u64,
    pub bytes: u64,
}

#[derive(Debug, Serialize)]
pub struct DownloadStatistics {
    pub total_file_count: u64,
    pub total_bytes: u64,
    pub period_file_count: u64,
    pub period_bytes: u64,
    pub domains: Vec<DomainStatistics>,
}

#[derive(Debug, Deserialize)]
pub struct HistoryMigrationRecord {
    #[serde(default)]
    download_id: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    file_name: String,
    #[serde(default)]
    format: String,
    #[serde(default)]
    quality: String,
    #[serde(default)]
    filesize: u64,
    #[serde(default)]
    timestamp: i64,
    #[serde(default)]
    status: Option<String>,
}

fn database_path() -> Result<PathBuf, String> {
    Ok(PathBuf::from(crate::app_data_folder()?).join("statistics.db"))
}

fn open_database(path: &std::path::Path) -> Result<Connection, String> {
    let connection = Connection::open(path).map_err(|error| error.to_string())?;
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| error.to_string())?;
    connection
        .execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS completed_downloads (
                 record_id TEXT PRIMARY KEY NOT NULL,
                 domain TEXT NOT NULL,
                 file_name TEXT NOT NULL,
                 bytes INTEGER NOT NULL CHECK (bytes >= 0),
                 completed_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_completed_downloads_time
                 ON completed_downloads(completed_at);
             CREATE INDEX IF NOT EXISTS idx_completed_downloads_domain
                 ON completed_downloads(domain);
             CREATE TABLE IF NOT EXISTS statistics_migrations (
                 migration_key TEXT PRIMARY KEY NOT NULL
             );",
        )
        .map_err(|error| error.to_string())?;
    Ok(connection)
}

fn domain_from_url(url: &str) -> String {
    if url
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("magnet:"))
    {
        return "Torrent".to_string();
    }

    let parsed = url::Url::parse(url).ok();
    let extension = parsed.as_ref().map(|parsed| parsed.path()).unwrap_or(url);
    if std::path::Path::new(extension)
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("torrent") || extension.eq_ignore_ascii_case("magnet")
        })
    {
        return "Torrent".to_string();
    }

    parsed
        .and_then(|parsed| parsed.host_str().map(str::to_ascii_lowercase))
        .map(|host| host.strip_prefix("www.").unwrap_or(&host).to_string())
        .filter(|host| !host.is_empty())
        .unwrap_or_else(|| "Unknown source".to_string())
}

fn is_subtitle_file_name(file_name: &str) -> bool {
    let extension = std::path::Path::new(file_name)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default();
    SUBTITLE_FILE_EXTENSIONS
        .iter()
        .any(|subtitle_extension| extension.eq_ignore_ascii_case(subtitle_extension))
}

fn is_subtitle_history_record(item: &HistoryMigrationRecord) -> bool {
    item.format.eq_ignore_ascii_case("subtitle")
        || item.quality.eq_ignore_ascii_case("subtitle")
        || is_subtitle_file_name(&item.file_name)
}

fn history_record_id(item: &HistoryMigrationRecord) -> String {
    if item.download_id.trim().is_empty() {
        format!(
            "history:{}|{}|{}|{}",
            item.timestamp, item.url, item.file_name, item.filesize
        )
    } else {
        item.download_id.clone()
    }
}

fn insert_record(
    transaction: &Transaction<'_>,
    record_id: &str,
    domain: &str,
    file_name: &str,
    bytes: u64,
    completed_at: i64,
) -> Result<(), String> {
    let bytes = i64::try_from(bytes)
        .map_err(|_| "The completed file size is outside the supported range.".to_string())?;
    transaction
        .execute(
            "INSERT OR IGNORE INTO completed_downloads
             (record_id, domain, file_name, bytes, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![record_id, domain, file_name, bytes, completed_at],
        )
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn checked_total(value: i64) -> Result<u64, String> {
    u64::try_from(value).map_err(|_| "The stored statistics total is invalid.".to_string())
}

fn merge_statistics_domains(
    raw_domains: Vec<(String, i64, i64)>,
) -> Result<Vec<DomainStatistics>, String> {
    let mut merged = std::collections::HashMap::<String, (i64, i64)>::new();
    for (domain, file_count, bytes) in raw_domains {
        let display_domain = if domain == "youtu.be" {
            "youtube.com".to_string()
        } else {
            domain
        };
        let totals = merged.entry(display_domain).or_default();
        totals.0 = totals
            .0
            .checked_add(file_count)
            .ok_or_else(|| "The stored statistics total is invalid.".to_string())?;
        totals.1 = totals
            .1
            .checked_add(bytes)
            .ok_or_else(|| "The stored statistics total is invalid.".to_string())?;
    }

    let mut domains = merged
        .into_iter()
        .map(|(domain, (file_count, bytes))| {
            Ok(DomainStatistics {
                domain,
                file_count: checked_total(file_count)?,
                bytes: checked_total(bytes)?,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    domains.sort_by(|left, right| {
        right
            .bytes
            .cmp(&left.bytes)
            .then_with(|| right.file_count.cmp(&left.file_count))
            .then_with(|| left.domain.to_lowercase().cmp(&right.domain.to_lowercase()))
    });
    Ok(domains)
}

#[tauri::command]
pub fn record_completed_download(
    record_id: String,
    url: String,
    file_name: String,
    bytes: u64,
    completed_at: i64,
) -> Result<(), String> {
    if is_subtitle_file_name(&file_name) {
        return Ok(());
    }
    if record_id.trim().is_empty() {
        return Err("A completed download must have a stable record ID.".to_string());
    }
    if completed_at <= 0 {
        return Err("A completed download must have a valid completion time.".to_string());
    }

    let path = database_path()?;
    let mut connection = open_database(&path)?;
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    insert_record(
        &transaction,
        &record_id,
        &domain_from_url(&url),
        &file_name,
        bytes,
        completed_at,
    )?;
    transaction.commit().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn migrate_download_history(history: Vec<HistoryMigrationRecord>) -> Result<(), String> {
    let path = database_path()?;
    let mut connection = open_database(&path)?;
    migrate_history(&mut connection, history)
}

fn migrate_history(
    connection: &mut Connection,
    history: Vec<HistoryMigrationRecord>,
) -> Result<(), String> {
    let transaction = connection
        .transaction()
        .map_err(|error| error.to_string())?;
    let already_migrated: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM statistics_migrations WHERE migration_key = ?1)",
            [HISTORY_MIGRATION_KEY],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;

    if !already_migrated && !history.is_empty() {
        for item in &history {
            let completed = match item.status.as_deref() {
                None => true,
                Some(status) => {
                    status.eq_ignore_ascii_case("done") || status.eq_ignore_ascii_case("completed")
                }
            };
            if !completed
                || item.timestamp <= 0
                || item.file_name.trim().is_empty()
                || is_subtitle_history_record(item)
            {
                continue;
            }
            let record_id = history_record_id(item);
            insert_record(
                &transaction,
                &record_id,
                &domain_from_url(&item.url),
                &item.file_name,
                item.filesize,
                item.timestamp,
            )?;
        }
        transaction
            .execute(
                "INSERT INTO statistics_migrations(migration_key) VALUES (?1)",
                [HISTORY_MIGRATION_KEY],
            )
            .map_err(|error| error.to_string())?;
    }

    for item in &history {
        if is_subtitle_history_record(item) {
            transaction
                .execute(
                    "DELETE FROM completed_downloads WHERE record_id = ?1",
                    [history_record_id(item)],
                )
                .map_err(|error| error.to_string())?;
        }
    }

    let subtitle_records_cleaned: bool = transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM statistics_migrations WHERE migration_key = ?1)",
            [SUBTITLE_EXCLUSION_MIGRATION_KEY],
            |row| row.get(0),
        )
        .map_err(|error| error.to_string())?;
    if !subtitle_records_cleaned {
        transaction
            .execute(
                "DELETE FROM completed_downloads
                 WHERE lower(file_name) LIKE '%.ass'
                    OR lower(file_name) LIKE '%.lrc'
                    OR lower(file_name) LIKE '%.srt'
                    OR lower(file_name) LIKE '%.ssa'
                    OR lower(file_name) LIKE '%.srv1'
                    OR lower(file_name) LIKE '%.srv2'
                    OR lower(file_name) LIKE '%.srv3'
                    OR lower(file_name) LIKE '%.ttml'
                    OR lower(file_name) LIKE '%.vtt'",
                [],
            )
            .map_err(|error| error.to_string())?;
        transaction
            .execute(
                "INSERT INTO statistics_migrations(migration_key) VALUES (?1)",
                [SUBTITLE_EXCLUSION_MIGRATION_KEY],
            )
            .map_err(|error| error.to_string())?;
    }
    transaction.commit().map_err(|error| error.to_string())
}

#[tauri::command]
pub fn get_download_statistics(start_ms: i64, end_ms: i64) -> Result<DownloadStatistics, String> {
    if start_ms >= end_ms {
        return Err("The statistics date range is invalid.".to_string());
    }

    let path = database_path()?;
    let connection = open_database(&path)?;
    query_statistics(&connection, start_ms, end_ms)
}

fn query_statistics(
    connection: &Connection,
    start_ms: i64,
    end_ms: i64,
) -> Result<DownloadStatistics, String> {
    let (total_file_count, total_bytes): (i64, i64) = connection
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(bytes), 0) FROM completed_downloads",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|error| error.to_string())?;
    let (period_file_count, period_bytes): (i64, i64) = connection
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(bytes), 0)
             FROM completed_downloads WHERE completed_at >= ?1 AND completed_at < ?2",
            params![start_ms, end_ms],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|error| error.to_string())?;

    let mut statement = connection
        .prepare(
            "SELECT domain, COUNT(*), COALESCE(SUM(bytes), 0)
             FROM completed_downloads
             WHERE completed_at >= ?1 AND completed_at < ?2
             GROUP BY domain
             ORDER BY SUM(bytes) DESC, COUNT(*) DESC, domain COLLATE NOCASE ASC",
        )
        .map_err(|error| error.to_string())?;
    let raw_domains = statement
        .query_map(params![start_ms, end_ms], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(|error| error.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    let domains = merge_statistics_domains(raw_domains)?;

    Ok(DownloadStatistics {
        total_file_count: checked_total(total_file_count)?,
        total_bytes: checked_total(total_bytes)?,
        period_file_count: checked_total(period_file_count)?,
        period_bytes: checked_total(period_bytes)?,
        domains,
    })
}

#[tauri::command]
pub fn get_registration_timestamp() -> Result<Option<String>, String> {
    let path = PathBuf::from(crate::app_data_folder()?).join("registered_at.flag");
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    match DateTime::parse_from_rfc3339(raw.trim()) {
        Ok(timestamp) => Ok(Some(timestamp.with_timezone(&Utc).to_rfc3339())),
        Err(_) => {
            eprintln!("The local registration timestamp is invalid; its date will remain unknown.");
            Ok(None)
        }
    }
}

#[tauri::command]
pub fn record_registration_timestamp(
    timestamp: Option<String>,
    newly_registered: bool,
) -> Result<Option<String>, String> {
    let folder = PathBuf::from(crate::app_data_folder()?);
    let path = folder.join("registered_at.flag");

    if let Ok(existing) = std::fs::read_to_string(&path) {
        if let Ok(valid) = DateTime::parse_from_rfc3339(existing.trim()) {
            return Ok(Some(valid.with_timezone(&Utc).to_rfc3339()));
        }
    }

    let original = timestamp
        .as_deref()
        .and_then(|value| DateTime::parse_from_rfc3339(value).ok());
    let resolved = original
        .map(|value| value.with_timezone(&Utc))
        .or_else(|| newly_registered.then(Utc::now));
    let Some(resolved) = resolved else {
        eprintln!("Registration date is unavailable; no timestamp was inferred.");
        return Ok(None);
    };
    let normalized = resolved.to_rfc3339();
    std::fs::write(&path, &normalized).map_err(|error| error.to_string())?;
    Ok(Some(normalized))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_database() -> (PathBuf, Connection) {
        let path =
            std::env::temp_dir().join(format!("vid-dl-statistics-{}.db", uuid::Uuid::new_v4()));
        let connection = open_database(&path).unwrap();
        (path, connection)
    }

    #[test]
    fn migration_is_idempotent_and_keeps_repeated_downloads() {
        let (path, mut connection) = test_database();
        let history = || {
            vec![
                HistoryMigrationRecord {
                    download_id: "download-1".into(),
                    url: "https://example.com/one".into(),
                    file_name: "one.mp4".into(),
                    format: String::new(),
                    quality: String::new(),
                    filesize: 10,
                    timestamp: 100,
                    status: None,
                },
                HistoryMigrationRecord {
                    download_id: "download-2".into(),
                    url: "https://example.com/one".into(),
                    file_name: "one.mp4".into(),
                    format: String::new(),
                    quality: String::new(),
                    filesize: 10,
                    timestamp: 200,
                    status: None,
                },
            ]
        };
        migrate_history(&mut connection, history()).unwrap();
        migrate_history(&mut connection, history()).unwrap();

        let count: i64 = connection
            .query_row("SELECT COUNT(*) FROM completed_downloads", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 2);
        drop(connection);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn domains_normalize_and_magnets_are_grouped() {
        assert_eq!(
            domain_from_url("https://www.example.com/video"),
            "example.com"
        );
        assert_eq!(domain_from_url("magnet:?xt=urn:btih:abc"), "Torrent");
        assert_eq!(domain_from_url(r"C:\Downloads\movie.torrent"), "Torrent");
        assert_eq!(
            domain_from_url("https://example.com/files/movie.torrent"),
            "Torrent"
        );
        assert_eq!(domain_from_url("not a url"), "Unknown source");
    }

    #[test]
    fn statistics_merge_short_youtube_links_without_rewriting_stored_domains() {
        let (path, connection) = test_database();
        connection
            .execute(
                "INSERT INTO completed_downloads (record_id, domain, file_name, bytes, completed_at)
                 VALUES
                   ('short-link', 'youtu.be', 'short.mp4', 100, 150),
                   ('youtube', 'youtube.com', 'youtube.mp4', 200, 160)",
                [],
            )
            .unwrap();

        let summary = query_statistics(&connection, 100, 200).unwrap();
        assert_eq!(summary.domains.len(), 1);
        assert_eq!(summary.domains[0].domain, "youtube.com");
        assert_eq!(summary.domains[0].file_count, 2);
        assert_eq!(summary.domains[0].bytes, 300);
        let stored_domains: i64 = connection
            .query_row(
                "SELECT COUNT(DISTINCT domain) FROM completed_downloads",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored_domains, 2);

        drop(connection);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn invalid_registration_timestamps_are_not_accepted() {
        assert!(DateTime::parse_from_rfc3339("not a date").is_err());
    }

    #[test]
    fn statistics_use_inclusive_start_and_exclusive_end() {
        let (path, mut connection) = test_database();
        migrate_history(
            &mut connection,
            vec![
                HistoryMigrationRecord {
                    download_id: "at-start".into(),
                    url: "https://example.com/a".into(),
                    file_name: "a.mp4".into(),
                    format: String::new(),
                    quality: String::new(),
                    filesize: 10,
                    timestamp: 100,
                    status: None,
                },
                HistoryMigrationRecord {
                    download_id: "at-end".into(),
                    url: "https://example.com/b".into(),
                    file_name: "b.mp4".into(),
                    format: String::new(),
                    quality: String::new(),
                    filesize: 20,
                    timestamp: 200,
                    status: None,
                },
                HistoryMigrationRecord {
                    download_id: "failed".into(),
                    url: "https://example.com/failed".into(),
                    file_name: "failed.mp4".into(),
                    format: String::new(),
                    quality: String::new(),
                    filesize: 30,
                    timestamp: 150,
                    status: Some("failed".into()),
                },
            ],
        )
        .unwrap();

        let summary = query_statistics(&connection, 100, 200).unwrap();
        assert_eq!(summary.total_file_count, 2);
        assert_eq!(summary.total_bytes, 30);
        assert_eq!(summary.period_file_count, 1);
        assert_eq!(summary.period_bytes, 10);
        assert_eq!(summary.domains.len(), 1);
        assert_eq!(summary.domains[0].domain, "example.com");

        drop(connection);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn history_migration_does_not_count_subtitle_outputs() {
        let (path, mut connection) = test_database();
        migrate_history(
            &mut connection,
            vec![
                HistoryMigrationRecord {
                    download_id: "subtitle".into(),
                    url: "https://example.com/video".into(),
                    file_name: "captions.en.vtt".into(),
                    format: "VTT".into(),
                    quality: "Subtitle".into(),
                    filesize: 10,
                    timestamp: 100,
                    status: None,
                },
                HistoryMigrationRecord {
                    download_id: "video".into(),
                    url: "https://example.com/video".into(),
                    file_name: "video.mp4".into(),
                    format: "MP4".into(),
                    quality: "1080p".into(),
                    filesize: 100,
                    timestamp: 100,
                    status: None,
                },
            ],
        )
        .unwrap();

        let summary = query_statistics(&connection, 0, 200).unwrap();
        assert_eq!(summary.total_file_count, 1);
        assert_eq!(summary.total_bytes, 100);
        drop(connection);
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn subtitle_exclusion_removes_existing_file_and_labeled_records() {
        let (path, mut connection) = test_database();
        let transaction = connection.transaction().unwrap();
        insert_record(
            &transaction,
            "old-subtitle-file",
            "example.com",
            "captions.en.vtt",
            10,
            100,
        )
        .unwrap();
        insert_record(
            &transaction,
            "old-mislabeled-subtitle",
            "example.com",
            "captions.mp4",
            20,
            110,
        )
        .unwrap();
        insert_record(
            &transaction,
            "real-video",
            "example.com",
            "video.mp4",
            100,
            120,
        )
        .unwrap();
        transaction.commit().unwrap();
        connection
            .execute(
                "INSERT INTO statistics_migrations(migration_key) VALUES (?1)",
                [HISTORY_MIGRATION_KEY],
            )
            .unwrap();

        migrate_history(
            &mut connection,
            vec![HistoryMigrationRecord {
                download_id: "old-mislabeled-subtitle".into(),
                url: "https://example.com/video".into(),
                file_name: "captions.mp4".into(),
                format: "MP4".into(),
                quality: "Subtitle".into(),
                filesize: 20,
                timestamp: 110,
                status: None,
            }],
        )
        .unwrap();

        let summary = query_statistics(&connection, 0, 200).unwrap();
        assert_eq!(summary.total_file_count, 1);
        assert_eq!(summary.total_bytes, 100);
        drop(connection);
        let _ = std::fs::remove_file(path);
    }
}
