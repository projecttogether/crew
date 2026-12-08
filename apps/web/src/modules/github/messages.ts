import { defineMessages } from "@/i18n";

export const messages = defineMessages({
  en: {
    title: "GitHub",
    description:
      "Product Owner agents read their product's repository. Public repositories work without setup; for private ones, connect a GitHub App.",
    status: "GitHub App",
    notConnected: "No GitHub App yet: Product Owners read public repositories only.",
    appId: "App ID",
    privateKey: "Private key",
    stored: "Stored ({hint})",
    missing: "Missing",

    step1: "Step 1: Create the GitHub App",
    step1Text:
      "On GitHub, open the settings of the organization that owns the repositories, then Developer settings → GitHub Apps → New GitHub App. Give it a name and a homepage URL (any page, e.g. this app's address), and turn off Webhook → Active.",
    step1Permissions:
      "Under Repository permissions, set Contents to Read-only, Issues to Read and write, and Metadata to Read-only. Crew only reads for now; write access to issues is for issue drafts later. Under Where can this GitHub App be installed?, choose Only on this account.",
    openGithub: "Open GitHub (new App for your account)",

    step2: "Step 2: Create a private key",
    step2Text:
      "On the App's page, note the App ID at the top. Under Private keys, choose Generate a private key; GitHub downloads a .pem file.",

    step3: "Step 3: Install the App",
    step3Text:
      "On the App's page, open Install App, choose the organization, then Only select repositories and pick the products' repositories.",

    step4: "Step 4: Enter the App ID and the key, then check",
    step4Text:
      "The key is stored encrypted and never shown again; only its fingerprint is, as GitHub lists it on the App's page.",
    privateKeyPlaceholder: "Contents of the .pem file",
    privateKeyHint: "Paste the whole content of the .pem file.",
    replace: "Replace",
    keep: "Keep stored key",
    save: "Save",
    saved: "GitHub App saved",
    check: "Check",
    checking: "Checking…",
    checkApp: "App: {name}",
    checkRepositories: "Repositories the App can read",
    checkTruncated: "More repositories than listed.",
  },
  de: {
    title: "GitHub",
    description:
      "Product-Owner-Agenten lesen das Repository ihres Produkts. Öffentliche Repositorys gehen ohne Einrichtung; für private verbinde eine GitHub App.",
    status: "GitHub App",
    notConnected: "Noch keine GitHub App: Product Owner lesen nur öffentliche Repositorys.",
    appId: "App-ID",
    privateKey: "Privater Schlüssel",
    stored: "Gespeichert ({hint})",
    missing: "Fehlt",

    step1: "Schritt 1: GitHub App anlegen",
    step1Text:
      "Öffne auf GitHub die Einstellungen der Organisation, der die Repositorys gehören, dann Developer settings → GitHub Apps → New GitHub App. Gib einen Namen und eine Homepage-URL an (eine beliebige Seite, z. B. die Adresse dieser App) und schalte Webhook → Active aus.",
    step1Permissions:
      "Setze unter Repository permissions Contents auf Read-only, Issues auf Read and write und Metadata auf Read-only. Crew liest vorerst nur; Schreibzugriff auf Issues ist für spätere Issue-Entwürfe. Wähle unter Where can this GitHub App be installed? Only on this account.",
    openGithub: "GitHub öffnen (neue App für dein Konto)",

    step2: "Schritt 2: Privaten Schlüssel erzeugen",
    step2Text:
      "Notiere auf der Seite der App die App-ID oben. Wähle unter Private keys Generate a private key; GitHub lädt eine .pem-Datei herunter.",

    step3: "Schritt 3: App installieren",
    step3Text:
      "Öffne auf der Seite der App Install App, wähle die Organisation, dann Only select repositories und die Repositorys der Produkte.",

    step4: "Schritt 4: App-ID und Schlüssel eingeben, dann prüfen",
    step4Text:
      "Der Schlüssel wird verschlüsselt gespeichert und nie wieder angezeigt, nur sein Fingerabdruck, so wie GitHub ihn auf der Seite der App anzeigt.",
    privateKeyPlaceholder: "Inhalt der .pem-Datei",
    privateKeyHint: "Füge den ganzen Inhalt der .pem-Datei ein.",
    replace: "Ersetzen",
    keep: "Gespeicherten Schlüssel behalten",
    save: "Speichern",
    saved: "GitHub App gespeichert",
    check: "Prüfen",
    checking: "Wird geprüft…",
    checkApp: "App: {name}",
    checkRepositories: "Repositorys, die die App lesen kann",
    checkTruncated: "Es gibt mehr Repositorys als aufgeführt.",
  },
});
