// Local Windows adapter. Never pass worker credentials on a command line.
using System;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;

class Account {
    static int Main(string[] argv) {
        try {
            var id = WindowsIdentity.GetCurrent();
            var principal = new WindowsPrincipal(id);
            if (principal.IsInRole(WindowsBuiltInRole.Administrator)) return 2;
            // Also reject a filtered administrator token (standard UAC session).
            foreach (var group in id.Groups)
                if (group.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid)) return 2;
            var scope = DataProtectionScope.CurrentUser;
            var salt = Encoding.UTF8.GetBytes("NEXUS-0.4/" + id.User.Value);
            switch (argv[0]) {
                case "account": Console.Write(id.Name); break;
                case "protect":
                    Console.Write(Convert.ToBase64String(ProtectedData.Protect(
                        Encoding.UTF8.GetBytes(Console.In.ReadToEnd()), salt, scope)));
                    break;
                case "open":
                    Console.Write(Encoding.UTF8.GetString(ProtectedData.Unprotect(
                        Convert.FromBase64String(Console.In.ReadToEnd()), salt, scope)));
                    break;
                case "startup":
                    Console.Write(Environment.GetFolderPath(Environment.SpecialFolder.Startup));
                    break;
                default: return 1;
            }
            return 0;
        } catch { return 1; }
    }
}
