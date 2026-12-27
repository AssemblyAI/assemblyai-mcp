export interface DownloadLink {
  site: "google_drive" | "github";
  url: string;
  note: string;
}

const DRIVE_FILE_PATH = /^\/file\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/;
const GITHUB_FILE_PATH = /^(\/[^/]+\/[^/]+)\/blob\//;

/** The download link behind a Google Drive or GitHub file page, or undefined for any other URL. */
export function downloadLink(page: string): DownloadLink | undefined {
  const url = new URL(page);
  if (url.hostname === "drive.google.com") {
    const id = DRIVE_FILE_PATH.exec(url.pathname)?.[1] ?? (url.pathname === "/open" ? url.searchParams.get("id") : null);
    if (!id) return undefined;
    const direct = new URL("https://drive.google.com/uc");
    direct.searchParams.set("id", id);
    direct.searchParams.set("export", "download");
    const resourceKey = url.searchParams.get("resourcekey");
    if (resourceKey) direct.searchParams.set("resourcekey", resourceKey);
    return {
      site: "google_drive",
      url: direct.href,
      // Google Drive serves larger files, and files that are not shared, as a web page.
      note:
        "That link opens a Google Drive page, so its download link was submitted instead. If the job fails, " +
        'ask the user to share the file with "Anyone with the link" and check that it is under 100 MB.',
    };
  }
  if (url.hostname === "github.com" && GITHUB_FILE_PATH.test(url.pathname)) {
    url.pathname = url.pathname.replace(GITHUB_FILE_PATH, "$1/raw/");
    return {
      site: "github",
      url: url.href,
      note:
        "That link opens a GitHub page, so its download link was submitted instead. If the job fails, " +
        "check that the repository is public.",
    };
  }
  return undefined;
}
