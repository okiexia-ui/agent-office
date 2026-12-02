// Launch the packaged helper with the same in-process kernel restriction as the
// Finder window, without asking the logged-in user's picker for a real bookmark.
#include "WorkspaceSandbox.h"
#include <stdio.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 12) return 64;
    char profile[32768], diagnostic[1024] = {0};
    FILE *input = fopen(argv[1], "rb");
    if (!input) return 65;
    size_t count = fread(profile, 1, sizeof(profile) - 1, input);
    if (!feof(input) || ferror(input)) return 65;
    fclose(input);
    profile[count] = '\0';
    if (restrictOfficeDocuments(profile, argv[2], argv[3], argv[4], argv[5],
                                argv[6], argv[7], argv[8], argv[9], diagnostic, sizeof(diagnostic)) != 0) {
        fprintf(stderr, "Workspace sandbox failed: %s\n", diagnostic);
        return 66;
    }
    execv(argv[10], argv + 10);
    perror("execv");
    return 69;
}
