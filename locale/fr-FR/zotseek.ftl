# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.

## Context menu items

zotseek-menu-findRelated = Rechercher des documents en rapport

## Toolbar

zotseek-toolbar-openZotSeek = Ouvrir ZotSeek
zotseek-toolbar-findSimilar = Rechercher des documents similaires

## Index status column

zotseek-column-notIndexed = Notice pas encore indexée avec ces réglages.
zotseek-column-firstFailed = Échec de la première indexation. Aucun passage n’est interrogeable. Relancez l’indexation.
zotseek-column-firstIncomplete = Première indexation incomplète. Certains passages sont interrogeables. Relancez l’indexation pour récupérer le texte manquant.
zotseek-column-indexed = Toutes les sources demandées sont indexées.
zotseek-column-limited = Plafond de passages atteint. Relevez-le et réparez l’index pour inclure davantage de texte.
zotseek-column-empty = Indexation terminée. Aucune des sources demandées ne contient de texte exploitable.
zotseek-column-updateNeeded = Mise à jour de l’index nécessaire. Aucun passage n’est interrogeable.
zotseek-column-updateNeededSearchable = Mise à jour de l’index nécessaire. Certains passages sont interrogeables.
zotseek-column-updateFailed = Mise à jour ou réparation de l’index incomplète. Aucun passage n’est interrogeable. Vérifiez les sources et réessayez.
zotseek-column-updateFailedSearchable = Mise à jour ou réparation de l’index incomplète. Certains passages sont interrogeables. Vérifiez les sources et réessayez.
zotseek-column-excluded = Le marqueur d’exclusion suspend l’indexation. Retirez-le pour la reprendre.
zotseek-column-unknown = État d’indexation non vérifié. Mettez l’index à jour pour le vérifier.
zotseek-column-loading = Vérification de l’état d’indexation…
zotseek-column-previous = Ce résultat correspond aux réglages précédents. Aucune nouvelle source détectée. La prochaine passe vérifiera les nouveaux réglages.

## Preference pane

zotseek-pref-title = ZotSeek
zotseek-pref-indexStatistics = Stockage de l’index local · Tous modèles
zotseek-counts-title = Notices du périmètre de mise à jour
zotseek-counts-user = { zotseek-pref-indexScopeUser.label }
zotseek-counts-all = { zotseek-pref-indexScopeAll.label }
zotseek-counts-selection = Notices de cette opération
zotseek-counts-summary = Résumé
zotseek-counts-full = Texte intégral
zotseek-counts-withNotes = Avec notes filles
zotseek-counts-withoutNotes = Sans notes filles
zotseek-counts-withBooks = Avec les livres
zotseek-counts-withoutBooks = Sans les livres
zotseek-counts-total = Total
zotseek-counts-searchable = Interrogeables
zotseek-counts-covered = Couvertes
zotseek-counts-pending = En incident
zotseek-counts-help = Une notice peut rester interrogeable en cas d’incident. La couverture inclut les notices vides après vérification et les textes limités par vos réglages.
zotseek-counts-totals = Total { $total } · Interrogeables { $searchable } · Couvertes { $covered } · En incident { $pending }
zotseek-counts-ready = Des passages sont disponibles pour la recherche sémantique.
zotseek-counts-notReady = Les notices comptabilisées ne contiennent aucun passage interrogeable.
zotseek-counts-empty = Aucune notice dans ce périmètre.
zotseek-counts-unresolved = Aucune notice n’a encore pu être vérifiée.
zotseek-counts-unavailable = Les décomptes de notices sont indisponibles.
zotseek-pref-incompleteScope = Décomptes incomplets. Certaines bibliothèques ou notices sont temporairement indisponibles. Actualisez pour vérifier à nouveau.
zotseek-pref-papersIndexed = Notices avec passages
zotseek-pref-totalChunks = Nombre de passages
zotseek-pref-storageUsed = Espace utilisé
zotseek-pref-storageHelp = Les passages comptabilisés proviennent des sources activées, tous modèles et bibliothèques accessibles confondus, même si leur vecteur est illisible. L’espace utilisé correspond au fichier complet de la base de données.
zotseek-pref-model = Modèle
zotseek-pref-avg = Moyenne
zotseek-pref-chunksPerPaper = passages par document
zotseek-pref-lastIndexed = Dernière indexation
zotseek-pref-refreshStats =
    .label = Actualiser les statistiques
zotseek-pref-compactDatabase =
    .label = Compacter la base de données
zotseek-pref-reclaimMiB =
    .label = Compacter la base de données (gain estimé de { $size } Mio)
zotseek-pref-reclaimGiB =
    .label = Compacter la base de données (gain estimé de { $size } Gio)
zotseek-indexing-skippedRemoved = Documents supprimés ignorés : { $count }
zotseek-pref-autoCompact =
    .label = Compacter automatiquement la base lorsque Zotero est inactif
zotseek-pref-autoCompactDesc = Le compactage ne démarre que si le gain d’espace est suffisant et qu’aucune indexation n’est en cours.
zotseek-pref-indexingMode = Mode d’indexation
zotseek-pref-abstractOnly = Résumé uniquement
zotseek-pref-abstractOnlyMenu =
    .label = Résumé uniquement (plus rapide)
zotseek-pref-abstractSpeed = Rapide · Environ un passage par document
zotseek-pref-abstractDesc = Indexe le titre et le résumé pour faciliter la recherche par sujet.
zotseek-pref-fullPaper = Document intégral
zotseek-pref-fullPaperMenu =
    .label = Document intégral (plus complet)
zotseek-pref-fullSpeed = Complet · Environ un à deux passages par page
zotseek-pref-fullDesc = Indexe le titre, le résumé, toutes les captures HTML et tous les PDF, y compris les suppléments.
zotseek-pref-indexNotes =
    .label = Indexer aussi les notes filles
zotseek-pref-indexNotesDesc = Chaque note fille constitue une source distincte. Décochez cette option pour masquer immédiatement les passages des notes. Lancez une mise à jour pour confirmer leur suppression.
zotseek-pref-mcpServer = Accès des agents d’IA
zotseek-pref-mcpServerLabel =
    .label = Autoriser les agents d’IA à rechercher dans ma bibliothèque (serveur MCP local)
zotseek-pref-mcpServerDesc = Les applications locales peuvent lire les résultats, y compris les passages complets. Les clients connectés peuvent les transmettre à des services externes.
zotseek-pref-mcpServerUrl = Commande de connexion
zotseek-pref-mcpServerWarning = Le port HTTP de Zotero est indisponible. Si le serveur HTTP est désactivé, choisissez « Activer et redémarrer » dans Paramètres → Avancés. L’API de la bibliothèque peut rester désactivée.
zotseek-pref-autoIndexing = Indexation automatique
zotseek-pref-autoIndexLabel =
    .label = Indexer automatiquement les nouveaux documents
zotseek-pref-autoIndexDesc = Indexe en arrière-plan les nouveaux documents et les modifications pertinentes, y compris pour les documents sans PDF.
zotseek-pref-delayLabel = Délai avant l’indexation
zotseek-pref-seconds = secondes
zotseek-pref-delayDesc = Délai d’attente après le dernier ajout de document avant de lancer l’indexation automatique.
zotseek-pref-noteDelayLabel = Délai avant la réindexation d’une note modifiée
zotseek-pref-noteDelayDesc = Délai d’attente après la dernière modification d’une note avant de réindexer le document parent.
zotseek-pref-indexScope = Bibliothèques à indexer
zotseek-pref-indexScopeUser =
 .label = Ma bibliothèque
zotseek-pref-indexScopeAll =
 .label = Toutes les bibliothèques
zotseek-pref-indexScopeDesc = Sélectionnez les bibliothèques à inclure dans les mises à jour et l’indexation automatique.
zotseek-pref-searchSettings = Paramètres de recherche
zotseek-pref-resultsToShow = Nombre de résultats
zotseek-pref-resultsToShowDesc = Nombre de résultats à afficher (de 5 à 100)
zotseek-pref-minSimilarity = Similarité minimale
zotseek-pref-minSimilarityDesc = % — Filtre les résultats de la recherche sémantique (de 0 à 100). Les résultats par mots-clés ne sont pas soumis à ce seuil.
zotseek-pref-advancedSettings = Paramètres avancés
zotseek-pref-maxTokens = Nombre maximal de jetons par passage
zotseek-pref-maxTokensDesc = Taille maximale d’un passage (de 200 à 8 000 jetons)
zotseek-pref-maxChunks = Nombre maximal de passages par document
zotseek-pref-maxChunksDesc = Limite pour les documents longs (de 1 à 200)
zotseek-pref-excludeBooks =
    .label = Exclure les livres de l’indexation et de la recherche
zotseek-pref-excludeBooksDesc = Masque les livres déjà indexés. Décochez cette option pour les inclure de nouveau dans les résultats.
zotseek-pref-excludeTag = Marqueur d’exclusion
zotseek-pref-excludeTagDesc = Ignore les documents portant ce marqueur lors de l’indexation. Les passages déjà indexés restent accessibles. Laissez ce champ vide pour désactiver l’exclusion.
zotseek-pref-actions = Actions
zotseek-pref-updateIndex =
    .label = Mettre à jour l’index
zotseek-pref-recommended = ✓ Recommandé
zotseek-pref-updateIndexDesc = Vérifie les sources sélectionnées de chaque document, y compris les fichiers précédemment indisponibles.
zotseek-pref-rebuildIndex =
    .label = Reconstruire l’index
zotseek-pref-rebuildIndexDesc = Vide l’index de toutes les bibliothèques pour tous les modèles, puis indexe les documents admissibles des bibliothèques sélectionnées avec le modèle actif.
zotseek-pref-clearIndex =
    .label = Vider l’index
zotseek-pref-destructive = ⚠ Irréversible
zotseek-pref-clearIndexDesc = Supprime tous les vecteurs de la base de données. Vous devrez ensuite réindexer votre bibliothèque.
zotseek-pref-about = À propos
zotseek-pref-githubRepo =
    .value = Dépôt GitHub
zotseek-pref-modelLine = Modèle actif · { $model }
zotseek-pref-avgLine = Moyenne : { $avg } passages par document
zotseek-pref-lastIndexedLine = Dernière indexation : { $date }
zotseek-pref-compacted = Base de données compactée
zotseek-pref-compactionFailed = Échec du compactage
zotseek-pref-healthHeader = État de la base de données

## Search dialog

zotseek-search-search =
    .value = Rechercher
zotseek-search-placeholder =
    .placeholder = Saisissez votre requête pour lancer la recherche…
zotseek-search-historyClear = Effacer l’historique de recherche
zotseek-search-historyCleared = Historique de recherche effacé
zotseek-search-addQuery =
    .label = +
    .tooltiptext = Ajouter une requête à combiner avec ET ou OU
zotseek-search-searchBtn =
    .label = Rechercher
zotseek-search-and =
    .label = ET
zotseek-search-or =
    .label = OU
zotseek-search-using =
    .value = selon
zotseek-search-minimum =
    .label = Minimum
zotseek-search-product =
    .label = Produit
zotseek-search-average =
    .label = Moyenne
zotseek-search-andDesc =
    .value = — les résultats doivent correspondre aux deux requêtes
zotseek-search-query2 =
    .value = Requête 2
zotseek-search-query3 =
    .value = Requête 3
zotseek-search-query4 =
    .value = Requête 4
zotseek-search-enterQuery = Saisissez la requête { $n }…
zotseek-search-removeQuery =
    .label = ✕
    .tooltiptext = Supprimer cette requête
zotseek-search-mode =
    .value = Mode
zotseek-search-modeHybrid =
    .label = 🔗 Hybride (recommandé)
zotseek-search-modeSemantic =
    .label = 🧠 Sémantique uniquement
zotseek-search-modeKeyword =
    .label = 🔤 Mots-clés uniquement
zotseek-search-modeDesc =
    .value = Type de correspondance : 🔗 les deux recherches · 🧠 sens · 🔤 mots-clés
zotseek-search-results =
    .value = Résultats
zotseek-search-bySection = Par section
zotseek-search-byLocation = Par emplacement (passages distincts)
zotseek-search-settings =
    .label = ⚙ Paramètres
    .tooltiptext = Ouvrir les paramètres de ZotSeek
zotseek-search-openSelected =
    .label = Ouvrir la sélection
zotseek-search-close =
    .label = Fermer
zotseek-search-initializing = Initialisation de la recherche…
zotseek-search-hybrid = Hybride
zotseek-search-semantic = Sémantique
zotseek-search-keyword = Mots-clés
zotseek-search-loadingModel = Chargement du modèle d’IA… Le premier chargement peut prendre un moment.
zotseek-search-finding = Recherche en cours ({ $mode })…
zotseek-search-findingMulti = Recherche en cours ({ $mode }, { $op })…
zotseek-search-noItemsFound = Aucun document trouvé
zotseek-search-showInLibrary = Afficher dans la bibliothèque
zotseek-search-showItemsInLibrary = Afficher la sélection dans la bibliothèque ({ $count })
zotseek-search-addToCollection = Ajouter à la collection
zotseek-search-noCollections = Aucune collection
zotseek-search-moreCollections = … et { $count } de plus
zotseek-search-foundItems = Documents trouvés : { $count }
zotseek-search-foundItemsFromMatches = Documents trouvés : { $count } pour { $matches } correspondances
zotseek-search-foundItemsQuery = Documents trouvés : { $count } ({ $query })
zotseek-search-searching = Recherche en cours…
zotseek-search-searchLabel = Rechercher
zotseek-search-searchingMoment = Lancement imminent de la recherche…
zotseek-search-retrying = L’index a changé. Nouvelle tentative de recherche…
zotseek-search-indexBusy = La mise à jour de l’index se poursuit. Réessayez dans un instant.
zotseek-search-failed = Échec de la recherche — { $error }
zotseek-search-noItemsMatchingAll = Aucun document ne correspond à toutes les requêtes
zotseek-search-matchBoth = — les résultats doivent correspondre aux deux requêtes
zotseek-search-matchAll = — les résultats doivent correspondre à toutes les requêtes
zotseek-search-matchAny = — les résultats peuvent correspondre à l’une des requêtes

## Results table columns

zotseek-column-match = Pertinence
zotseek-column-title = Titre
zotseek-column-authors = Auteurs
zotseek-column-year = Année
zotseek-column-location = Emplacement
zotseek-column-section = Section

## Source labels

zotseek-source-abstract = Résumé
zotseek-source-fulltext = Texte intégral
zotseek-source-title = Titre
zotseek-source-methods = Méthodes
zotseek-source-results = Résultats
zotseek-source-content = Contenu
zotseek-source-note = Note
zotseek-source-annotation = Annotation
zotseek-search-hybrid-menuitem =
    .label = 🔗 Hybride (recommandé)
zotseek-search-semantic-menuitem =
    .label = 🧠 Sémantique uniquement
zotseek-search-keyword-menuitem =
    .label = 🔤 Mots-clés uniquement

## Similar documents dialog

zotseek-similar-title =
    .title = Rechercher des documents similaires
zotseek-similar-similarTo = Documents similaires à { " " }
zotseek-similar-loading = Chargement…
zotseek-similar-openSelected =
    .label = Ouvrir la sélection
zotseek-similar-close =
    .label = Fermer
zotseek-similar-initFailed = Échec de l’initialisation — { $error }
zotseek-similar-noSource = Aucun document source sélectionné
zotseek-similar-finding = Recherche de documents similaires…
zotseek-similar-loadingModel = Chargement du modèle d’IA…
zotseek-similar-searching = Recherche en cours…
zotseek-similar-noResults = Aucun document similaire trouvé
zotseek-similar-found = Documents similaires trouvés : { $count }
zotseek-similar-searchFailed = Échec de la recherche — { $error }

## Indexing progress

zotseek-indexing-title = Indexation ZotSeek
zotseek-indexing-clearTitle = Vidage de l’index ZotSeek
zotseek-indexing-clearConfirmTitle = Vider l’index ZotSeek
zotseek-indexing-clearConfirmMsg = Tous les vecteurs enregistrés seront supprimés. Vous devrez réindexer votre bibliothèque.

    Continuer ?
zotseek-indexing-initStorage = Initialisation du stockage…
zotseek-indexing-deletingAll = Suppression de tous les vecteurs…
zotseek-indexing-clearedSuccess = L’index a été vidé.
zotseek-indexing-clearedMsg = L’index a été vidé.

    Vous pouvez à présent réindexer votre bibliothèque.
zotseek-indexing-rebuildTitle = Reconstruire l’index ZotSeek
zotseek-indexing-rebuildConfirmTitle = Reconstruire l’index ZotSeek
zotseek-indexing-rebuildConfirmMsg = La reconstruction vide l’index de toutes les bibliothèques pour tous les modèles. Vous devrez ensuite confirmer les bibliothèques à indexer.

    Continuer ?
zotseek-indexing-rebuildScope = Vider tout l’index, puis réindexer uniquement les documents admissibles dans { $scope } avec le modèle actif ? Une interruption après le vidage peut laisser l’index incomplet.
zotseek-indexing-rebuildingTitle = Reconstruction de l’index ZotSeek
zotseek-indexing-clearingExisting = Vidage de l’index actuel…
zotseek-indexing-existingCleared = Index actuel vidé
zotseek-indexing-loading = Chargement…
zotseek-indexing-alreadyInProgress = Une indexation est déjà en cours…
zotseek-indexing-selectItems = Sélectionnez les documents à indexer.
zotseek-indexing-selectCollection = Sélectionnez d’abord une collection.

    Cliquez sur une collection dans le panneau de gauche.
zotseek-indexing-emptyCollection = La collection « { $name } » ne contient aucun document à indexer.
zotseek-indexing-emptyCollections = Les { $count } collections sélectionnées ne contiennent aucun document à indexer.
zotseek-indexing-updateTitle = ZotSeek – Mettre à jour l’index de la bibliothèque
zotseek-indexing-updateConfirmMsg = ZotSeek vérifiera les sources sélectionnées pour chaque document dans { $scope }.
zotseek-indexing-scopeUser = votre bibliothèque personnelle
zotseek-indexing-scopeAll = toutes vos bibliothèques (personnelle et de groupe)

zotseek-resume-title = ZotSeek – Reprendre l’indexation
zotseek-resume-message = Une indexation a été interrompue. Vérifier de nouveau les { $count } documents dans { $scope } avec ces paramètres ?
zotseek-resume-scopeLibrary = vos bibliothèques
zotseek-resume-scopeUserLibrary = votre bibliothèque personnelle
zotseek-resume-scopeCollection = la collection « { $name } »
zotseek-resume-scopeCollections = les { $count } collections sélectionnées
zotseek-resume-scopeNotes = les documents indexés comportant des notes

zotseek-notesBackfill-disabled = L’option « Indexer aussi les notes filles » est désactivée.

    Activez-la dans Paramètres → ZotSeek, puis relancez cette opération.
zotseek-notesBackfill-scanning = Recherche des documents indexés comportant des notes…
zotseek-notesBackfill-none = Aucun document déjà indexé ne comporte de note à ajouter. Les notes des nouveaux documents seront prises en compte lors de la mise à jour de l’index.
zotseek-notesBackfill-title = ZotSeek – Ajouter les notes aux documents déjà indexés
zotseek-notesBackfill-confirmMsg = ZotSeek vérifiera les sources sélectionnées des documents indexés comportant des notes ({ $count }). Les vecteurs des passages identiques seront réutilisés.

    Continuer ?

zotseek-repair-title = ZotSeek – Vérifier et réparer l’index
zotseek-repair-incompleteScope = Seules les notices accessibles peuvent être vérifiées. Relancez la réparation lorsque les autres notices seront disponibles.
zotseek-repair-confirmMsg = ZotSeek vérifiera toutes les sources sélectionnées des documents indexés ({ $count }). Les vecteurs des passages identiques seront réutilisés. ZotSeek demandera confirmation avant de retirer les passages exclus.

    Durée estimée : { $hours ->
        [0] { $minutes } min
       *[other] { $hours } h
    }, davantage sur un ordinateur plus lent. La vérification s’effectue en arrière-plan. Vous pouvez la suspendre, l’annuler ou quitter Zotero et la reprendre au prochain démarrage. Continuer ?
zotseek-repair-selected = Notices indexées de la sélection uniquement
zotseek-repair-entire = Toutes les notices accessibles de cet index
zotseek-repair-noneSelected = La sélection ne contient aucune notice indexée pour le modèle actif. Indexez d’abord la sélection.
zotseek-repair-model = Choisissez le mode de cette réparation avec le modèle { $model }. Vos préférences resteront inchangées.
zotseek-repair-full = { zotseek-pref-fullPaper }
zotseek-repair-summary = { zotseek-pref-abstractOnly }
zotseek-repair-notes = Inclure les notes filles
zotseek-repair-notesOff = Les notes filles sont désactivées. Activez-les dans les préférences pour réparer leurs passages.
zotseek-repair-incomplete = Vérification incomplète
zotseek-repair-excluded = Notices exclues par marqueur ({ $count }). Retirez le marqueur d’exclusion pour les vérifier.
zotseek-repair-pages = p. { $pages }
zotseek-repair-summaryRetry = Notices à reprendre après résolution des incidents ci-dessous · { $retry }
zotseek-repair-detail-missing = Source indisponible. Rétablissez le fichier et réessayez.
zotseek-repair-detail-unreadable = Échec de lecture. Vérifiez la source dans Zotero et réessayez.
zotseek-repair-detail-unverified = Texte non vérifiable. Rétablissez l’original ou actualisez le cache de texte et réessayez.
zotseek-repair-detail-unknown = Source ou nombre de pages incertain. Vérifiez l’original et réessayez après le chargement de Zotero.
zotseek-repair-detail-history = Couverture antérieure inconnue pour cette demande.
zotseek-repair-detail-missingPassage = Passage manquant rétabli.
zotseek-repair-detail-damagedPassage = Texte ou lien incohérent corrigé.
zotseek-repair-detail-changed = Contenu indexé mis à jour.
zotseek-repair-detail-invalidVector = Vecteur invalide. Rétablissez la source et réessayez.
zotseek-repair-detail-embedding = Échec du calcul du vecteur. Vérifiez le modèle et réessayez.
zotseek-repair-detail-limited = Plafond de passages atteint. Relevez-le et relancez la réparation pour inclure davantage de texte.
zotseek-repair-detail-removed = Clé de source absente de la notice. Passages correspondants retirés.
zotseek-repair-detail-concurrent = Modification pendant la vérification. Relancez la mise à jour.
zotseek-repair-detail-reduction = Retrait à confirmer. Vérifiez le périmètre et réessayez.
zotseek-repair-detail-retained = Actualisation reportée. Les passages vérifiés encore disponibles sont conservés.
zotseek-repair-detail-partial = Première couverture incomplète. Passages vérifiés conservés.
zotseek-indexing-source-summary = Fiche bibliographique
zotseek-indexing-source-attachment = Pièce jointe
zotseek-repair-replaceIntent = Une autre réparation est en attente. Remplacer sa demande de reprise par celle-ci ? La précédente ne sera plus proposée au démarrage.
zotseek-repair-detail-rebuiltVector = Vecteur invalide remplacé.
zotseek-repair-none = Aucun document n’a encore été indexé avec le modèle actif. Il n’y a rien à vérifier.
zotseek-repair-starting = Préparation de la vérification…
zotseek-repair-checking = Vérification du document { $current } sur { $total }
zotseek-repair-complete = Périmètre demandé vérifié
zotseek-repair-summaryChecked = { $checked } { $checked ->
    [one] document vérifié
   *[other] documents vérifiés
} · Réparations : { $repaired }
zotseek-repair-summaryChunks = { $embedded } { $embedded ->
    [one] passage vectorisé
   *[other] passages vectorisés
} · Vecteurs réutilisés : { $reused }
zotseek-repair-cancelled = Vérification de l’index annulée
zotseek-repair-modelChanged = Le modèle a changé. La vérification s’est arrêtée. Relancez-la depuis le menu.
zotseek-repair-failed = Échec de la vérification de l’index — { $error }
zotseek-repair-offer-title = ZotSeek – Vérifier votre index
zotseek-repair-offer-message = ZotSeek peut vérifier les passages manquants et les liens rompus dans votre index actuel.

    ZotSeek relira les documents indexés avec le modèle actif ({ $count }) et corrigera uniquement les entrées concernées. Durée estimée : { $hours ->
        [0] { $minutes } min
       *[other] { $hours } h
    }, davantage sur un ordinateur plus lent. La vérification s’effectue en arrière-plan. Vous pouvez la suspendre, l’annuler ou quitter Zotero et la reprendre au prochain démarrage.

    Vous pouvez aussi la lancer plus tard depuis le menu ZotSeek → Vérifier et réparer l’index.
zotseek-repair-offer-checkNow = Vérifier maintenant
zotseek-repair-offer-later = Plus tard
zotseek-repair-resumeMessage = La vérification et la réparation de l’index ont été interrompues. Vérifier de nouveau les documents indexés ({ $count }) ?

    Les documents déjà réparés seront conservés en l’état.
zotseek-indexing-noItemsSelected = Aucun document sélectionné
zotseek-indexing-removedItems = Documents retirés de l’index pour l’ensemble des modèles : { $count }.
zotseek-indexing-notInIndex = Aucun des documents sélectionnés ne figurait dans l’index.
zotseek-indexing-removeFailed = Échec du retrait de l’index
zotseek-indexing-mode = Mode d’indexation : { $mode }
zotseek-indexing-checking = Recherche des documents déjà indexés…
zotseek-indexing-skippedExcluded = Documents exclus ou indisponibles ignorés : { $count }
zotseek-indexing-skippedIndexed = Documents inchangés ignorés : { $count }
zotseek-indexing-nothingToIndex = Aucun nouveau passage à enregistrer.
zotseek-indexing-loadingModel = Chargement du modèle d’IA (Transformers.js)…
zotseek-indexing-modelLoaded = Modèle d’IA chargé
zotseek-indexing-batchExtracting = Lot { $current }/{ $total } – Extraction du texte…
zotseek-indexing-batchEmbedding = Lot { $current }/{ $total } – Génération des vecteurs…
zotseek-indexing-batchEmbeddingChunks = Lot { $current }/{ $total } – Vectorisation des passages
zotseek-indexing-chunksFailed = ⚠ Passages ignorés : { $count } ({ $items }). ZotSeek réessaiera lors de la prochaine indexation.
zotseek-indexing-extractionFailed = ⚠ Notices dont la lecture est incomplète · { $count } ({ $items })
zotseek-indexing-batchSaving = Lot { $current }/{ $total } – Enregistrement du point de reprise…
zotseek-indexing-checkpoint = Point de reprise { $current }/{ $total } · Réussites { $items } · Passages enregistrés { $chunks }
zotseek-indexing-complete = Indexation terminée
zotseek-indexing-completeNew = Notices traitées avec succès lors de cette opération · { $count }
zotseek-indexing-completeChunks = Passages enregistrés lors de cette opération · { $count }
zotseek-indexing-completeDuration = Durée : { $duration }
zotseek-indexing-completeNoContent = Documents sans contenu exploitable : { $count }.
zotseek-indexing-retainedPdfs = Lecture du PDF incomplète pour { $count } document(s). Les entrées précédentes de l’index sont conservées. Consultez le journal de débogage et réessayez.
zotseek-indexing-retainedSnapshots = Captures web indisponibles pour { $count } document(s). Le texte précédent est conservé. Relancez la mise à jour dès que les fichiers sont accessibles.
zotseek-indexing-completeUnchanged = Notices dont le contenu demandé reste inchangé · { $count }
zotseek-indexing-completeFailed = Notices dont la lecture est incomplète · { $count }. Consultez le journal de débogage pour en savoir plus.
zotseek-indexing-completeTruncated = Documents partiellement indexés : { $count }. Pour inclure davantage de passages, augmentez le nombre maximal de passages par document, puis lancez « Vérifier et réparer l’index ».
zotseek-indexing-completeWarnings = Indexation terminée avec des avertissements. Consultez les détails ci-dessous.
zotseek-indexing-completeSuccess = Indexation terminée avec succès
zotseek-indexing-cancelled = Indexation annulée
zotseek-indexing-failed = Échec de l’indexation — { $error }
zotseek-indexing-progressTitle = ZotSeek
zotseek-indexing-autoResult = { $indexed } notices indexées, { $partial } partielles, { $unchanged } inchangées, { $skipped } ignorées, { $failed } en échec.
zotseek-indexing-autoInterrupted = Avant l’erreur, { $indexed } notices ont été indexées et { $partial } partiellement indexées.
zotseek-indexing-progressItem = Indexation de « { $title } »
zotseek-indexing-progressLoadingModel = Chargement du modèle…
zotseek-indexing-allExcluded = Aucun document à indexer.
zotseek-indexing-extracting = Extraction…
zotseek-indexing-noContent = ✗ Aucun contenu trouvé
zotseek-indexing-alreadyUpToDate = ✓ Déjà à jour
zotseek-indexing-embedding = Vectorisation en cours ({ $current }/{ $total })…
zotseek-indexing-saving = Enregistrement…
zotseek-indexing-chunksIndexed = ✓ Passages indexés : { $count }
zotseek-indexing-chunksIndexedWithFailed = ⚠ Passages indexés : { $count } · Échecs : { $failed }

## Export to Collection (issue #28)


zotseek-export-saveAsCollection =
    .label = Enregistrer les résultats dans une collection
zotseek-export-addToCollectionNew =
    .label = Nouvelle collection…
zotseek-export-dialogTitle =
    .title = Enregistrer les résultats dans une collection
zotseek-export-nameLabel =
    .value = Nom de la collection
zotseek-export-libraryLabel =
    .value = Bibliothèque
zotseek-export-ok =
    .label = Enregistrer
zotseek-export-cancel =
    .label = Annuler
zotseek-export-itemcountSimple = Documents : { $count } → { $destination }
zotseek-export-itemcountFiltered = Documents : { $kept } sur { $total } → { $destination } ({ $reasons })
zotseek-export-reasonOtherLibrary = Autres bibliothèques : { $count }
zotseek-export-reasonDeleted = Supprimés : { $count }
zotseek-export-itemcountEmpty = Aucun document à ajouter.
zotseek-export-statusExported = Documents ajoutés à « { $name } » : { $count }.
zotseek-export-statusExportedSkipped = Documents ajoutés à « { $name } » : { $count } · Ignorés : { $skipped }.
zotseek-export-statusFailed = Échec de l’enregistrement des résultats dans une collection.

## Preference group headers

zotseek-prefs-group-status = État
zotseek-prefs-group-models = Modèles
zotseek-prefs-group-indexing = Indexation
zotseek-prefs-group-search = Recherche
zotseek-prefs-group-maintenance = Intégrations et maintenance
zotseek-prefs-exclusions = Exclusions

## Model section headers (fallbacks existed in XHTML only; adds the missing ftl entries)

zotseek-pref-embeddingModelTitle = Modèle de vectorisation
zotseek-pref-manageModelsTitle = Gérer les modèles téléchargés

zotseek-progress-pause = Suspendre
zotseek-progress-resume = Reprendre
zotseek-progress-cancel = Annuler
zotseek-progress-close = Fermer
zotseek-progress-paused = En pause
zotseek-progress-eta = Temps restant
zotseek-progress-starting = Démarrage…

## Model and server controls

zotseek-server-title = Serveur d’inférence local
zotseek-server-intro = Utilisez un modèle de vectorisation hébergé par LM Studio, Ollama, llama.cpp ou vLLM sur cet ordinateur, via une API compatible avec OpenAI. Seules les connexions locales sont autorisées.
zotseek-server-url =
    .value = URL du serveur
zotseek-server-test =
    .label = Tester la connexion
zotseek-server-secret = Clé d’API (facultative)
zotseek-server-model =
    .value = Modèle
zotseek-server-add =
    .label = Ajouter le modèle
zotseek-server-queryPrefix = Préfixe de requête
zotseek-server-docPrefix = Préfixe de document
zotseek-server-prefixHint = Pour les familles de modèles connues comme Nomic et E5, ces champs sont remplis automatiquement. Sinon, laissez-les vides sauf indication contraire dans la fiche du modèle.
zotseek-server-connecting = Connexion en cours…
zotseek-server-available = Connexion établie. Choisissez un modèle à tester parmi les { $count } proposés.
zotseek-server-empty = Connexion établie. Chargez d’abord un modèle sur le serveur.
zotseek-server-choose = Choisissez un modèle…
zotseek-server-auth = HTTP { $status }. Vérifiez la clé d’API et testez de nouveau la connexion.
zotseek-server-testing = Test de { $name }…
zotseek-server-noVector = Le modèle { $name } n’a renvoyé aucun vecteur.
zotseek-server-tested = { $name } ({ $dims } dimensions). Vérifiez les préfixes et cliquez sur « Ajouter le modèle ».
zotseek-server-chat = Ce modèle semble destiné au dialogue. La qualité de recherche risque d’être faible.
zotseek-server-added = Modèle ajouté. Sélectionnez-le dans le menu « Modèle de vectorisation ».
zotseek-action-error = Échec de l’opération — { $error }
zotseek-model-download = Télécharger le modèle
zotseek-model-downloadPrompt = Télécharger { $model } depuis huggingface.co (environ { $size } Mo) ? Aucune donnée de votre bibliothèque ne sera envoyée.
zotseek-model-downloadStart = Téléchargement de { $model }…
zotseek-model-downloadFile = Téléchargement de { $model }, fichier { $done } sur { $total }
zotseek-model-fill = Compléter le modèle
zotseek-model-fillPrompt = Indexer avec ce modèle les notices éligibles déjà connues de l’index local ({ $count }) ?
zotseek-model-startFailed = Impossible de démarrer l’indexation. Rouvrez les paramètres et réessayez.
zotseek-model-bundled = Intégré
zotseek-model-downloaded = Téléchargé
zotseek-model-downloadSize = À télécharger · { $size } Mo
zotseek-model-multilingual = Multilingue
zotseek-model-coverage = Seules les notices déjà connues de l’index local sont éligibles. Mettez à jour la bibliothèque pour inclure les nouvelles notices.
zotseek-model-noWork = Aucune notice éligible à traiter pour ce modèle.
zotseek-model-busy = Indexation en arrière-plan…
zotseek-model-left = Compléter le modèle ({ $count })
zotseek-model-stats = Documents : { $items } · Passages : { $chunks } · { $mb } Mo
zotseek-model-remove = Supprimer
zotseek-model-removeTitle = Supprimer le modèle
zotseek-model-keepBuiltIn = Le modèle intégré ne peut pas être supprimé.
zotseek-model-keepActive = Sélectionnez un autre modèle avant de supprimer celui-ci.
zotseek-model-removeServer = Supprimer { $model } et ses vecteurs de ZotSeek ? Le serveur restera inchangé.
zotseek-model-removeLocal = Supprimer les fichiers et les vecteurs indexés du modèle { $model } ?
zotseek-model-removeHint = La suppression d’un modèle téléchargé efface également ses vecteurs. Le modèle intégré et le modèle actif sont protégés.
zotseek-model-active = Actif
zotseek-model-server = Serveur · { $url }
zotseek-model-lookup = Recherche des documents…
zotseek-indexing-clearFailed = Impossible de vider l’index — { $error }
zotseek-indexing-missing = Document non indexé
zotseek-indexing-offer = Indexer « { $title } » maintenant ?
zotseek-indexing-batchItem = Lot { $current }/{ $total } — { $title }
zotseek-indexing-compacted = Taille après compactage : { $after } Mio au lieu de { $before } Mio. Gain de { $saved } Mio.
zotseek-search-andOperator = ET
zotseek-search-orOperator = OU
zotseek-search-notLocal = Ce document ne figure pas dans votre bibliothèque Zotero locale.
zotseek-search-selectedCount = Documents sélectionnés dans la bibliothèque — { $count }
zotseek-search-missingCount = Documents absents de la bibliothèque locale — { $count }
zotseek-search-openFailed = Impossible d’ouvrir ce document dans Zotero.
zotseek-search-dialogFailed = Impossible d’ouvrir la fenêtre de recherche.
zotseek-search-addFailed = Impossible d’ajouter les documents à la collection.
zotseek-export-results = Résultats ZotSeek
zotseek-export-similarResults = Documents similaires trouvés avec ZotSeek
zotseek-export-similarTitle = Documents similaires à « { $title } » trouvés avec ZotSeek
zotseek-server-failed = Échec de la connexion

zotseek-indexing-source-html = captures HTML
zotseek-indexing-source-pdf = PDF
zotseek-indexing-source-note = notes filles
zotseek-indexing-reduceConfirm = Supprimer les passages des sources suivantes pour les notices et le modèle sélectionnés ? { $sources }. Les fichiers Zotero et les autres modèles sont conservés.
zotseek-indexing-reductionDeferred = { $count } notices nécessitent une confirmation avant suppression de passages. Lancez une mise à jour.
zotseek-indexing-repairScope = Mode { $mode } pour le modèle { $model }. Inclure les notes filles ? { $notes }
