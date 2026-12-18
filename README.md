# Petit Bac — en ligne à 2

Jeu du petit bac pour 2 joueurs à distance, en temps réel, avec une roue pour tirer la lettre.

## Jouer
1. Ouvre le site (GitHub Pages), entre ton pseudo et clique sur **Créer une partie**.
2. Copie le lien d'invitation et envoie-le à ton adversaire.
3. Lance la partie, tournez la roue, remplissez les catégories : le premier qui a tout rempli peut crier **STOP !**
4. Corrigez ensemble (clic sur une réponse pour la valider/refuser), puis manche suivante.

**Barème :** 15 pts si seul à répondre, 10 pts si réponse différente, 5 pts si même réponse.

Temps réel via un relais MQTT public sur WebSocket sécurisé (EMQX, avec HiveMQ et Mosquitto en secours) : aucun serveur à héberger, fonctionne en Wi-Fi comme en 4G/5G.
La partie est sauvegardée : si quelqu'un rafraîchit la page ou perd le réseau, il revient automatiquement dans la partie.
