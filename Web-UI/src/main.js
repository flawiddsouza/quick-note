import { createApp } from 'vue'
import { createPinia } from 'pinia'
import './main.css'
import App from './App.vue'
import { watchForUpdates } from './update'

// before anything else, so no takeover goes unseen
watchForUpdates()

const pinia = createPinia()
const app = createApp(App)

app.use(pinia)
app.mount('#app')
