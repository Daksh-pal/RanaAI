import fastifyWebsocket from "@fastify/websocket";
import fastify from "fastify";


async function mainServer() {
    const app = fastify({logger:true})
    await app.register(fastifyWebsocket);


    app.get("/ws" ,{ websocket: true }, (socket , request) => {
        socket.on("message" , (data:string) => {
            const text = data.toString();
            socket.send(`Server received ${text}`);
        })
    })

    await app.listen({ port: 3000, host: '0.0.0.0' })

}