# tinyASR Français — PWA hors ligne

Application web installable pour transcrire du français avec tinyASR, sans envoyer l’audio sur un serveur. Le moteur WebAssembly, le modèle français et la détection d’activité vocale sont inclus dans le dépôt.

## Fonctions

- Enregistrement micro avec transcription en direct.
- Transcription de fichiers audio ou vidéo.
- Lecture et export WAV de la dernière prise.
- Interface en français, installable sur l’écran d’accueil.
- Fonctionnement hors ligne après le premier chargement complet.

## Installation

Publiez ce dossier sur un hébergement statique HTTPS, par exemple GitHub Pages. À la première ouverture, laissez l’application terminer l’initialisation : le service worker télécharge alors environ 40 Mo de ressources. L’indicateur **Application disponible hors ligne** confirme que le cache est prêt.

Ajoutez ensuite l’application à l’écran d’accueil :

- Android / Chrome : menu du navigateur, puis **Installer l’application** ou **Ajouter à l’écran d’accueil**.
- iPhone / iPad / Safari : **Partager**, puis **Sur l’écran d’accueil**.

Le micro nécessite HTTPS ou `localhost`. Pour tester localement :

```sh
python3 -m http.server 8080
```

Ouvrez ensuite `http://localhost:8080`.

## Ressources

- Moteur et modèles : [tinyASR](https://github.com/dkaraush/tinyasr).
- Modèle utilisé : `fr-de.tzf`, avec la langue `fr` sélectionnée explicitement.
- Licence Apache 2.0 : voir `LICENSE`.

Les fichiers modèle sont stockés décompressés pour que l’application n’ait pas besoin de `DecompressionStream` pour fonctionner hors ligne.
