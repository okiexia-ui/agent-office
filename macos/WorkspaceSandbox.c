#include "WorkspaceSandbox.h"
#include <sandbox.h>
#include <stdint.h>
#include <stdio.h>

// Seatbelt's parameterized entry point is the one used by sandbox-exec. A weak
// link lets us show an error and exit on systems that do not provide it.
extern int sandbox_init_with_parameters(const char *, uint64_t, const char *const *, char **)
    __attribute__((weak_import));

int restrictOfficeDocuments(const char *profile, const char *documents, const char *workspace,
                            const char *cloudDocuments, const char *cloudWorkspace,
                            const char *preferences, const char *support, const char *bundle, const char *entry,
                            char *diagnostic, size_t capacity) {
    const char *parameters[] = {"DOCS", documents, "WORK", workspace,
                                "DOCS_ALIAS", cloudDocuments, "WORK_ALIAS", cloudWorkspace,
                                "PREFS", preferences, "SUPPORT", support, "CODE", bundle, "ENTRY", entry, NULL};
    if (!sandbox_init_with_parameters) {
        snprintf(diagnostic, capacity, "macOS does not provide the required sandbox.");
        return -1;
    }
    char *error = NULL;
    int result = sandbox_init_with_parameters(profile, 0, parameters, &error);
    if (result != 0) snprintf(diagnostic, capacity, "%s", error ? error : "macOS rejected the workspace policy.");
    if (error) sandbox_free_error(error);
    return result;
}
