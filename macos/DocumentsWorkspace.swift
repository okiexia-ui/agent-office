import AppKit

private func workspaceError(_ text: String) -> NSError {
    NSError(domain: "AgentOffice.Workspace", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
}

private func canonical(_ url: URL) -> URL { url.standardizedFileURL.resolvingSymlinksInPath() }
private func inside(_ url: URL, _ directory: URL) -> Bool {
    url.path == directory.path || url.path.hasPrefix(directory.path + "/")
}

// The system picker performs the initial selection. Start the web view, helpers
// and model processes only after the kernel has accepted this specific root.
struct DocumentsWorkspace {
    let root: URL
    private let documents: URL
    private let home: URL
    private let device: String
    private let inode: String
    private let bookmark: Data
    private let newSelection: Bool

    private static func bookmarkURL(_ home: URL) -> URL {
        home.appendingPathComponent("Library/Application Support/Agent Office/workspace.bookmark")
    }

    static func promptAtNextLaunch() { UserDefaults.standard.set(true, forKey: "chooseWorkspaceAtNextLaunch") }

    private static func identity(_ url: URL) throws -> (String, String) {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeDirectory,
              let device = attributes[.systemNumber] as? NSNumber,
              let inode = attributes[.systemFileNumber] as? NSNumber else {
            throw workspaceError("请选择一个已有文件夹。")
        }
        return (device.stringValue, inode.stringValue)
    }

    static func choose() throws -> DocumentsWorkspace? {
        guard let account = getpwuid(getuid()), let directory = account.pointee.pw_dir else {
            throw workspaceError("无法确定当前 Mac 账户的个人目录。")
        }
        let home = URL(fileURLWithPath: String(cString: directory), isDirectory: true)
        let documents = canonical(home.appendingPathComponent("Documents", isDirectory: true))
        let preference = home.appendingPathComponent(".agent-office/workspace-location.json")
        let saved = (try? Data(contentsOf: preference)).flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
        if !UserDefaults.standard.bool(forKey: "chooseWorkspaceAtNextLaunch"),
           let saved = saved, let data = try? Data(contentsOf: bookmarkURL(home)) {
            var stale = false
            if let grant = try? URL(resolvingBookmarkData: data, options: [.withSecurityScope, .withoutUI, .withoutMounting],
                                    relativeTo: nil, bookmarkDataIsStale: &stale),
               !stale, grant.startAccessingSecurityScopedResource() {
                let root = canonical(grant)
                if root.path.hasPrefix(documents.path + "/"), root.path == saved["workspaceRoot"],
                   let (device, inode) = try? identity(root), device == saved["device"], inode == saved["inode"] {
                    return DocumentsWorkspace(root: root, documents: documents, home: home, device: device, inode: inode,
                                              bookmark: data, newSelection: false)
                }
                grant.stopAccessingSecurityScopedResource()
            }
        }
        let panel = NSOpenPanel()
        panel.title = "选择 Agent Office 工作区"
        panel.message = "在「文稿」中选择一个专用文件夹，或点「新建文件夹」。本次运行只可访问「文稿」中的这个文件夹及其子目录。"
        panel.prompt = "使用这个工作区"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.directoryURL = documents
        if let path = saved?["workspaceRoot"], path.hasPrefix(documents.path + "/") {
            panel.directoryURL = URL(fileURLWithPath: path, isDirectory: true)
        }
        while panel.runModal() == .OK, let url = panel.url {
            let root = canonical(url)
            if root.path.hasPrefix(documents.path + "/") {
                let (device, inode) = try identity(root)
                let data = try url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
                return DocumentsWorkspace(root: root, documents: documents, home: home, device: device, inode: inode,
                                          bookmark: data, newSelection: true)
            }
            let alert = NSAlert()
            alert.messageText = "请选择「文稿」内的一个子文件夹"
            alert.informativeText = "可以在「文稿」中创建文件夹，再选它作为工作区。"
            alert.runModal()
            panel.directoryURL = documents
        }
        return nil
    }

    func activate() throws {
        guard let resource = Bundle.main.url(forResource: "workspace-sandbox", withExtension: "sb") else {
            throw workspaceError("缺少工作区权限配置。请重新下载完整应用。")
        }
        let bundle = canonical(Bundle.main.bundleURL)
        guard !inside(bundle, documents) || inside(bundle, root) else {
            throw workspaceError("请先将 Agent Office.app 移到「应用程序」或「下载」再打开。当前应用位于所选工作区以外的「文稿」目录中。")
        }
        let profile = try String(contentsOf: resource, encoding: .utf8)
        let cloud = canonical(home.appendingPathComponent("Library/Mobile Documents/com~apple~CloudDocs/Documents", isDirectory: true))
        let cloudRoot: String
        if let cloudIdentity = try? Self.identity(canonical(cloud)), cloudIdentity == (try Self.identity(documents)) {
            cloudRoot = cloud.path + root.path.dropFirst(documents.path.count)
        } else {
            cloudRoot = root.path
        }
        if newSelection { try persistSelection() }
        let prefs = canonical(home.appendingPathComponent(".agent-office", isDirectory: true))
        let support = canonical(Self.bookmarkURL(home).deletingLastPathComponent())
        var diagnostic = [CChar](repeating: 0, count: 1024)
        guard restrictOfficeDocuments(profile, documents.path, root.path, cloud.path, cloudRoot,
                                      prefs.path, support.path, bundle.path, bundle.path, &diagnostic, diagnostic.count) == 0 else {
            throw workspaceError("无法启用工作区限制。\n" + String(cString: diagnostic))
        }
        guard try Self.identity(root) == (device, inode) else { throw workspaceError("工作区目录已被替换，请重新打开并选择。") }
    }

    private func persistSelection() throws {
        let directory = home.appendingPathComponent(".agent-office", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let bytes = try JSONEncoder().encode(["workspaceRoot": root.path, "device": device, "inode": inode])
        let preference = directory.appendingPathComponent("workspace-location.json")
        let grant = Self.bookmarkURL(home)
        try FileManager.default.createDirectory(at: grant.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try bookmark.write(to: grant, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: grant.path)
        try bytes.write(to: preference, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: preference.path)
        UserDefaults.standard.removeObject(forKey: "chooseWorkspaceAtNextLaunch")
    }

    func permits(_ url: URL) -> Bool {
        guard url.isFileURL, let identity = try? Self.identity(root), identity == (device, inode) else { return false }
        return inside(canonical(url), root)
    }

    var accountHome: String { home.path }

    // WKWebView reads the returned URL in another process. Give it bytes that
    // this restricted process has already read, never a changeable source path.
    func stageUpload(_ url: URL, in directory: URL) throws -> URL {
        let limit = 16 * 1024 * 1024
        guard permits(url) else { throw workspaceError("请从已授权的工作区选择文件。") }
        let fd = open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw workspaceError("无法读取所选文件。请检查权限并重新选择。") }
        let file = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? file.close() }
        var info = stat()
        guard fstat(fd, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_nlink == 1, info.st_size <= limit else {
            throw workspaceError("请选择不超过 16 MiB 的普通文件。")
        }
        var bytes = Data()
        while let chunk = try file.read(upToCount: min(64 * 1024, limit + 1 - bytes.count)), !chunk.isEmpty {
            bytes.append(chunk)
            guard bytes.count <= limit else { throw workspaceError("上传文件不能超过 16 MiB。") }
        }
        let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let copy = folder.appendingPathComponent(url.lastPathComponent)
        try bytes.write(to: copy, options: .withoutOverwriting)
        return copy
    }
}
